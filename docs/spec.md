# Product Spec: byok-sdk

> **Status**: Draft

Describe the product intent, users, workflows, acceptance scenarios, and constraints before implementation.

[Product direction and work entry points (Chinese, with an English summary)](product-direction.zh-CN.md) covers AiphaBee-first validation, low-interruption Bot collaboration and future public apps. Roadmap items do not change current contracts.

## Host ownership and execution topology

[ADR-0088 D5](adr/ADR-0088-sdk-capability-extensions.md#d5-personal-host-与-saas-host)
defines two ways to operate the same SDK. A user manages a **Personal Host**.
A provider manages a **SaaS Host** for its tenants. They share execution
semantics and extension contracts. Each retains its own state and grants.
One Host owns scheduling and recovery for a given piece of work. The SDK
execution record remains authoritative for each task's terminal state.

[Topology L and Topology H](host-execution-core.md#1-ownership-and-topology)
describe where coordination runs. A hosted service can dispatch to a device
daemon without a Personal Host. Connecting a product client to a user's
desktop Host leaves that Host in charge. These terms introduce no wire field,
new distribution, or automatic transfer of work between Hosts.

The [phase two proposal and evidence](researches/2026-12-19-host-evolution.md)
describe how to evaluate headless composition, recovery and long histories.
The proposed package entry and storage changes are outside this contract.

## Device-local market data in Desktop Bot

Desktop Bot offers Market data by default in each Bot's Tools settings. An
owner can switch it off per Bot. A Bot already using all 16 toolset slots
keeps its selections and can enable Market data after freeing a slot. The
Host exposes the nine reads and
calculations in [ADR-0086](adr/ADR-0086-market-data-toolset.md) as a direct
stdio toolset. The tools fetch delayed public market data on the device and
return data dates from the provider. A finance widget reads a validated
snapshot from the result of a tool called in the same task.

## Generic MCP server HTTP framing

The SDK exposes a Host-mounted Streamable HTTP framing through
`@byok-sdk/client/mcp-server/http`. It reuses the existing tools-only MCP core.
The stdio and HTTP entries pass caller-owned tool title, annotations and output
schema through, and expose request-scoped progress without changing result or
cancellation ownership. SDK-reserved helpers retain their existing tool contracts.
HTTP session identity is separate from task identity. MCP cancellation aborts
the waiting call signal; only the Host task API cancels a task.
The Host authenticates each caller before selecting its separate transport instance.
The transport validates Origin against trusted configuration and bounds bodies,
sessions, active calls and optional SSE queues. It owns no key or task ledger.
The default stateful mode retains caller sessions. Explicit `sessionMode: 'stateless'`
uses a request-scoped tools-only core without session IDs or affinity. The Host
authenticates and authorizes every request; Origin, protocol and body validation
remain enforced. Stateless mode has no SSE, session expiry/DELETE invalidation
or cross-request cancellation. It does not add an external session store.
See [the HTTP contract](mcp-server-http.md) for lifecycle and resource limits.

The [B2 Host reference](../examples/byok-mcp-server/README.md) supplies a separate
per-Bot key and admission ledger. It stores salted key hashes and immutable
ownership bindings. Scope and quota checks use current authenticated key state.
Task identity and quota reservation commit before dispatch. A retry reuses its
saved identity without another quota charge. Only an SDK device-terminal readback
can release a task slot. Revocation stops authorization; it does not cancel SDK
tasks. The reference adds no task/result authority or B3 tool implementation.

## Embedded server loopback listener

`@byok-sdk/server` exports `listenLoopback` for Topology L Hosts. It serves a
Host handler, such as `server.hono.fetch` or a Host-authenticated MCP router,
on `127.0.0.1` only. The Host supplies durable, identity-scoped port storage.
The daemon cursor identity includes `serverUrl`, so an assigned port never
changes. A new identity draws at most 16 ports from `[24000, 32768)` and
retries only `EADDRINUSE`/`EACCES`. An existing identity fails closed. The
listener binds before it claims the port, and it answers 503 until claim
readback and handler construction finish. A failed bind removes its own
listeners.

Requests must carry one exact `Host: 127.0.0.1:<port>` and an origin-form
target. The listener refuses Cookie, upgrades, CONNECT and browser fetch
metadata other than native fetch's `Sec-Fetch-Mode: cors`. It refuses every
Origin by default. Bodies are buffered and capped before dispatch (2 MiB
default). The listener is not authentication.

`allowedOrigins` is an opt-in list of exact loopback browser origins. When a
listed origin sends fetch metadata, only CORS mode passes. The listener answers its preflight
without dispatch and adds `Access-Control-Allow-Origin`, `Vary: Origin` and
`Access-Control-Expose-Headers: Mcp-Session-Id` to its responses. It never
allows credentials, and Cookie stays refused. It does not rewrite Origin. An
MCP handler must list the same origins in `createMcpHttpServer`'s
`allowedOrigins`, or its own Origin check refuses them. See the
[server README](../packages/server/README.md#browser-clients-from-loopback-origins).

## Embedded task input images

A trusted embedder uses `ByokServer.blobs.uploadInputImage({ bytes, contentType })`
to commit one image to its server's tenant without device credentials. The SDK
checks the PNG, JPEG, GIF, or WebP signature against the declared MIME and
computes the SHA-256 and byte count. The effective limit is the smaller of the
protocol's `INPUT_IMAGE_MAX_BYTES` (20 MiB) and the server's `maxBlobSizeBytes`.

A dispatch or steer with images carries 1–16 committed refs matching this
tenant's stored metadata. The device advertises `input-images` and the opened
runtime must support images. A blob supplied through the device's generic
artifact upload is checked by metadata only when used as an image. The SDK
checks the downloaded bytes against the declared hash and length.

Uploading the same bytes and MIME reuses a committed blob and refreshes its
orphan grace. Plaintext image refs on accepted tasks and steers do not pin
blobs. The existing orphan collector can remove the blob after the grace
period (24 hours by default), including between task acceptance and device
download. See the [server README](../packages/server/README.md#task-input-images)
for error codes.

## Canonical Terms

- **subscription lane** — a model-specific dispatch through a Claude.ai or
  ChatGPT sign-in in the corresponding CLI. The CLI owns authentication and
  BYOK never reads or forwards its provider credentials.
  Desktop Bot threads with another confirmed native sign-in use
  `device-default` and let the CLI choose the model and effort (#2930).
- **BYOK lane** — a Pi dispatch using a host-configured provider profile. When
  that profile requires authentication, its user-supplied key is held in the
  operating-system credential store. A credential-custody launcher, isolated
  from the dispatch process, projects the selected provider/model to Pi and
  hands only the required key to the Pi child, never through an environment
  that a model-callable tool inherits.
- **provider projection** — the deterministic, credential-blind `models.json`
  representation of one selected BYOK provider/model. Pi remains the sole
  provider registry, transport, and agent-loop authority; the projection is
  immutable for one process and failures never fall back to another target.
- **host MCP toolset** — a logical task requirement whose executable stdio
  MCP definition is owned by the device's local daemon configuration. The
  SaaS may name the toolset but cannot supply its command or credentials.

## Provider profile truth authority

`@byok-sdk/keys` 0.2.0 exposes one asynchronous `ProviderProfileStore`
contract with three independently selected adapters: in-memory, SQLite, and a
tenant-bound core `TruthStore`. Selecting the TruthStore adapter makes one
versioned snapshot of the complete, bounded model-provider registry the
non-secret profile authority. One CAS revision covers configure, delete, and
default-provider changes, so the invariant “at most one enabled profile” never
depends on a multi-record transaction.

The TruthStore body contains only validated provider metadata in deterministic
JSON. Its byte size and SHA-256 must match, its body must be inline and
canonical, and unknown fields, duplicate providers, stale revisions, or
malformed authority fail closed. The adapter never retries, merges, or mirrors
to SQLite. A host resolves a CAS conflict against the current authority.

Provider secrets remain exclusively in the host's local `SecretStore`; they
never enter TruthStore, protocol, cloud provider clients, or status output. A
failed profile write restores a secret changed by that same configure call or
surfaces an explicit rollback failure. The standalone Pi custody launcher
continues to use an explicitly selected, read-only SQLite profile database.
Keys adds no network listener, and dispatch does not depend on keys. Remote
secret provisioning exists only in the sealed, device-pulled form below; there
is no other remote path that writes a provider secret.

## Sealed remote provider provisioning

A provider API key may be entered in a host's web UI. The browser seals it
end-to-end to the target device's sealing public key; the host's API, control
plane, database and logs handle only ciphertext, which is deleted when the
device confirms or its TTL (at most 15 minutes) expires, and no server path
persists or logs plaintext. The device fetches the request itself with a
device assertion (the cloud notice carries only a request id), opens it in
memory, and stores the key only in its operating-system credential store.
Residual trust: the host's web code itself and its first device public-key
directory. A tampered web front end can capture the key as it is typed; a
party able to rewrite that directory can replace both the device identity and
the sealing key. The design defends server-side storage, logging, relay and
configuration tampering, not a malicious front end. HPKE base mode does not
authenticate the sender; authorization of an operation rests on the host's
authenticated session and device assertion.

- **One byte authority.** `@byok-sdk/core` owns the request schema, canonical
  AAD and sealing-key claim bytes, 256-byte plaintext padding with a 2-byte
  length prefix, and one-shot RFC 9180 base-mode seal/open for the single suite
  `DHKEM(P-256, HKDF-SHA256) / HKDF-SHA256 / AES-128-GCM`, built only on
  WebCrypto primitives, with no negotiation and no reusable context. The AAD
  binds tenant, device, sealing key id, request id, agent, operation, the
  non-secret monotonic operation generation, the expected provider triple, the
  expected enrollment and placement revisions, the config digest and the time
  window. RFC 9180 Appendix A.3.1 vectors, Project Wycheproof ECDH P-256 and
  AES-GCM vectors, bidirectional `@hpke/core` and `rust-hpke` interop, and
  hardened NSH QuickJS (`Policy::harden`) parity pass in CI; that is not an
  audit. The dedicated review of the self-implemented HPKE ran during
  acceptance (Codex acceptance report sdk-1, 2026-09-28): RFC 9180 §4/§5/§7 and
  A.3.1 — labeled KDF, KEM context, nonce/sequence, SEC1 point validation, the
  one-shot API and negative coverage — with Node/Bun conformance and
  `@hpke/core` interop, PASS for that scope. It is an internal code review, not
  an external audit; the owner approved one external audit covering `hpke.ts`,
  `sealed-payload/*`, and `@byok-sdk/core/direct-channel` to begin once Phase 2
  freezes, and it does not cover the browser matrix (Chromium/WebKit/Gecko,
  Ed25519 end to end), which downstream Host H2 integration will cover.
- **Sealing key.** The device's long-lived P-256 sealing key lives in its
  credential store, bound to the current enrollment; a new enrollment always
  generates a new key at the next epoch and rotation deletes the old private
  key. There is no forward secrecy for past ciphertexts if that private key
  leaks: TTL only shortens online retention and rotation only limits exposure
  across epochs. Keys never reads the client's enrollment identity key; the
  host signs the sealing-key claim with it through `@byok-sdk/client`
  `createStoredDeviceProofSigner`, allowlisting the device-proof operation
  `provider-secret-sealing-key.register`.
- **Device validation.** Before any write the device checks enrollment and key
  id, that the agent is placed on it, the config digest, the HPKE open, request
  replay (same id and digest returns the stored result; a different digest is a
  conflict), the per-profile generation high-watermark (which survives delete,
  so an older request stays rejected regardless of count or clock), a window of
  `0 < expiresAt - issuedAt <= 15 min` with bounded clock skew, that the
  provider kind is in the SDK vendor catalog (never `custom`; the endpoint is
  derived from the catalog, never supplied by the cloud), the `pi_model`
  schema, and the expected provider triple. `update_model` keeps the stored key
  only when kind, endpoint, auth mode and adapter are exactly unchanged;
  `replace_secret` must match the current credential scope and changes neither
  the provider revision nor its hash. Results and errors are closed-set codes
  that never carry plaintext or operating-system error detail. An optional key
  check after a change is a bounded, closed-set hint, never a readiness
  decision.
- **Order, identity and generations.** For a request addressed to this
  tenant and device, the durable local result for its request id and
  immutable request digest is returned before the current sealing key,
  placement or ciphertext is consulted; a readback-only path needs only the
  request id and the digest the Host stored at submission, so key rotation,
  a placement change or a deleted ciphertext never rewrites a historical
  result. The canonical device handler reads that durable result first and
  fetches/applies/completes only undecided operations. Requests bind the
  expected enrollment and placement revisions; the device re-reads an exact
  identity snapshot inside the configuration lock right before any
  credential-store write and rejects any difference. A client-based device
  reads the snapshot's tenant, device and enrollment revision with
  `readDeviceEnrollmentIdentity`; the enrollment revision is the decimal
  string of the enrollment's device-proof key epoch, which a Host issues from
  its device row as `String(proof_key_epoch)`. Current client source projects
  the fixed pairing key `identity` at epoch `0` (revision `"0"`); re-pair mints
  a new device id. A future proof-key rotation must carry its authenticated
  epoch into the local record and replace that projection in the same cut.
  The current enrollment read is not rotation observation.
  That fence covers only
  placement/enrollment writers that update the local record under the same
  configuration lock. A generation is consumed when its pending marker is
  written, so an older request never overtakes an interrupted newer one; the
  interrupted request is reported, not redone, and recovery needs a higher
  generation that re-supplies the key, or a delete. The request id and its
  digest are reserved store-wide in that same transaction, sharing one lookup
  scope with completed receipts: a reused id with a different digest is a
  conflict with no write on any profile and never displaces the original
  request's pending or completed facts.
- **Custody.** Every credential writer and reader holds the profile store's
  configuration lock — cross-process for the SQLite store and released by the
  operating system if the holder dies. A writer records a secret-free pending
  marker in the profile database before the credential-store write and clears
  it in the same SQLite transaction that commits the profile, the operation
  receipt and the generation watermark. The launcher, its admission check, the
  registry client and the key check read profile, pending state and key as one
  locked snapshot and refuse while a marker exists, so an "old profile + new
  key" pair is never readable. A marker left by a crash is never resolved by
  guessing: only a new operation that supplies a key, or a delete, clears it.

Pi execution requires an explicit `pi_model` configuration in that local
profile: context window, maximum output tokens, reasoning support, selected
thinking level, a thinking-level map that is complete or absent, and supported
protocol overrides.
The configuration is validated, persisted and included in the exact profile
hash. Missing or stale configuration rejects before credential access or Pi
startup. Direct provider transports do not require Pi configuration. Vendor
kind, endpoint and model name never infer it. By default the Pi provider id
is `byok-sdk-<profile_ref>`. A profile served by OpenCode Go may explicitly set
`pi_model.providerId: 'opencode-go'` with `api: 'openai-completions'`; the
schema refuses other ids and other APIs. Models not served by OpenCode Go
must not set it. Pi then applies its own OpenCode Go reasoning replay
(`reasoning` to `reasoning_content`) and session headers, including at a local
gateway. The SDK never rewrites request or response payloads. The optional
field is part of the persisted profile hash. The prepared lane refuses it.
Every keys-profile RPC launch rejects a Pi model-runtime composition error
before model resolution or session creation, so an invalid projection cannot
silently fall back to a built-in provider. A launch projects exactly one
profile and the profile store permits only one enabled profile. The launcher
isolates user model/auth files with a fresh private Pi directory; durable
workers receive the provider id bound to the sealed profile ref over private
launcher IPC and verify their single projection. Ambient provider credentials,
including `OPENCODE_API_KEY`, are excluded and refused by the child if present.
Model limits do not constitute Host ContextPack budgets or measured available
input tokens.

Direct OpenCode Go profiles use the explicit `provider_kind: 'opencode-go'`.
Each `checkProviderKey` call generates one random `x-opencode-session`, reused
across its bounded reasoning-only retry, and sends a truthful
`@byok-sdk/keys/<package version>` User-Agent. An endpoint or model name never
selects this behavior. Authentication failures keep their closed outcome
codes; a successful key check remains a UI hint. The added provider kind
widens the profile store CHECK set: stores with an earlier provider-kind set
are refused with `PROVIDER_STORE_SCHEMA_STALE` and remain unchanged. A Host
must explicitly provision a separate current store. Pi execution
separately requires the declared Pi identity above; provider kind does not
infer it.

Each newly created provider store owns a stable `credentialNamespaceId` matching
`ps_[0-9a-f]{32}`. SQLite creates the metadata row in the same transaction as
the rest of the schema. Registry, provisioning and launcher calls take the
Host's base `SecretStore` and scope it once with that store's namespace. Native
credential addresses have the form `<base>.scope.<namespace>.<name>`. Copies
retain the same identity and credentials. An independently provisioned store
gets its own identity. The envelope backend does not guarantee concurrent write
safety across stores.

Stores without a namespace return `PROVIDER_STORE_SCHEMA_STALE`. The Host
preserves the old database, provisions a current store on a new path and asks
the user to re-enter provider keys. Older shared-scope credentials remain in
place. If cleanup is requested, the Host reports it as incomplete and the user
can inspect the original backend for entries they can prove are retired.

For a recognized namespaced store, the Host obtains user approval, retires all
copies of the DB identity and passes the original base credential store to
`removeRetiredProviderCredentials(path, originalBaseSecretStore)`. The helper
checks a private immutable SQLite copy for the full recognized schema, the
store identity and all profile and pending refs. It then deletes only names
from those rows within the namespace it just read. Unknown layouts or invalid
identity rows report `PROVIDER_STORE_SCHEMA_STALE`. A missing, damaged or
changing file, or a file with a WAL, SHM or rollback-journal sidecar, reports
`PROVIDER_STORE_UNAVAILABLE`. Both errors occur before the helper calls the
credential backend. A backend failure stops cleanup. The Host can retry with
the same offline database and original backend after resolving the failure.

`listProviderProfileSecretNames(path)` returns sorted, unique names from the same
check. It never queries the credential backend. An empty list means there are
no names evidenced by the copy. For orphaned entries, the user can check the
original backend and account for the exact `<base>.scope.<retired-id>.` prefix,
including the final dot. Linux inventory lookups use exact Secret Service
attributes. The Host reports incomplete cleanup if the backend or ownership
cannot be verified.

`@byok-sdk/keys` can derive such a configuration from the pi-ai catalog that
the client pins. The table is a checked-in generated file; a test fails until
it is regenerated for the pinned pi-ai. Keys does not read pi-ai at run time. A derived configuration
is a value the Host stores in the local profile, and the same schema validates
it. A catalog entry that the schema cannot express exactly is refused with its
blocking fields, never narrowed.

`@byok-sdk/keys/model-route` is the headless configuration logic for a Pi model
route: vendor, model, thinking level and key. It is pure functions; the Host
renders the page, writes the copy and owns the transport. The entry loads in a
browser: its closure has no Node builtins, and it imports no `SecretStore`,
OS credential store, SQLite store or `ProviderRegistry`, reads no environment
and makes no network request.

- The model view lists the pinned catalog entries of a vendor and api,
  each `representable` (with input, reasoning and thinking levels) or
  `unrepresentable` (with its blocking paths).
- `PI_DEFAULT_THINKING_LEVEL` is generated from the pinned
  `@earendil-works/pi-coding-agent`; a client test fails on drift. When `off`
  is a selected model's only level, as for a non-reasoning model, the level is
  `off`, which the schema requires. Otherwise selecting a model sets the level
  Pi itself would run it at: the default level, clamped to the model's levels
  as pi-ai `clampThinkingLevel` clamps it (the nearest higher level, else the
  nearest lower one). A client test compares the two rules. A Host may show
  that level as its automatic choice. A stored profile keeps its stored level.
- `createModelRouteDraft`, `applyModelRouteChange`, `modelRouteView`,
  `validateModelRoute` and `modelRouteSubmission` take a draft and a context
  (catalog, stored public profile state, Host policy). Errors are field codes
  from `MODEL_ROUTE_ERROR_CODES`; the profile cross-field rules are the ones
  `ModelProviderProfileSchema` applies, from one implementation. A submission
  is profile input for that schema plus a separate secret action (`keep`,
  `none` or `replace`).
- A catalog or Host entry applies only when the draft's base URL normalizes to
  the vendor's own base URL, because the pinned Pi fills each undeclared
  `compat` key from the endpoint URL. At any other URL the model is manual.
  At that URL a representable entry equals the pinned pi-ai built-in model's
  configuration field by field. Run-time branches that pi-ai takes on its own
  provider id are outside that promise, because the projected provider id is
  `byok-sdk-<profile_ref>` unless the profile explicitly declares `opencode-go`.
  The declared identity enables Pi's OpenCode Go reasoning replay and session
  headers. In pi-ai 1.6.0, Anthropic message threads default on for
  `api.anthropic.com` regardless of provider id, including projected profiles
  when a session ID is available (`api/anthropic-messages.js:162`). The
  branches that differ include `cacheControlFormat` for
  openrouter `anthropic/*` models (`api/openai-completions.js:1262`), the
  xai `reasoning.encrypted_content` include, which differs only for grok-4.3
  at `off` (`api/openai-responses.js:305`), cerebras body-less overflow
  detection, which differs only for a 400 with an empty body
  (`utils/overflow.js:148`), the Responses tool-call id kept only for `OPENAI_TOOL_CALL_PROVIDERS`
  (`api/openai-responses.js:15`, `api/openai-responses-shared.js:105`), which
  applies only when replaying history from another model or provider id
  (`api/transform-messages.js:87`, `:120`),
  the error message prefix (`api/openai-responses.js:177`), and openrouter
  billed cost, read from the response only (`utils/openrouter-cost.js`). The pinned catalog
  drift test in `@byok-sdk/client` keeps a review list of these branches, so a
  pi-ai upgrade reviews them again.
- The `custom` kind has no adapter, auth mode or base URL of its own; a Host
  passes defaults in its policy. A Host entry is marked `host`. It is offered
  as representable only when `PiModelConfigSchema` accepts its config, the
  config projects the api it is listed under, and the profile rules of the
  vendor's adapter accept it (`providerProfileRouteIssues`, the same rules a
  submission meets); otherwise it is offered as unrepresentable, and selecting
  it falls back to manual. A policy that lists one vendor, api and model
  twice, or a Host entry whose model id a profile cannot hold (empty after
  trimming, over 160 characters, or containing NUL, CR or LF), is a Host
  programming error, and `modelRouteContext` throws. A vendor whose models the
  policy lists admits only those model ids, whatever the source, so validation
  does not depend on the order of edits.
- Every function maps a change value of the wrong type to a field code; a
  change naming no field throws.
- A stored key is reused only while `profile_ref`, `provider_kind`, `adapter`,
  `auth_mode` and the normalized `base_url` are unchanged
  (`providerSecretReusable`); otherwise the draft reports
  `secret_reentry_required`. The device rechecks a save with the same
  functions, on a context it builds itself with `modelRouteContext()` from its
  own stored profile and policy; it never accepts a catalog, stored state or
  policy from the page. No view contains a key.
- JSON fixture vectors under `packages/keys/src/fixtures/model-route/` give
  draft, change, new draft, view and submission for Hosts in other languages.

The launcher accepts the adapter's bounded absolute extension paths and an
absolute `--config` path. The profile supplies provider, thinking level, and
default model. An explicit `byok-profile` task selection can override the
model ID through the launcher's own `--model` argument. The override reuses
the profile's endpoint, API, and Pi settings. The pinned Pi catalog supplies
image input support for an override. The launcher refuses an override that
lacks verified support for required image input. The exact binding
still hashes the saved default model. The Pi child gets a
narrow inherited environment; arbitrary environment names, `BYOK_*` names and
ambient provider credentials are excluded. The profile SQLite schema includes
nullable `pi_model` and the singleton store metadata table. Launch requires the
current schema and a valid credential namespace before credential access.

## Pre-1.0 package version policy

All public packages use one version: the aligned dispatch packages
and `@byok-sdk/keys`. Before 1.0, PATCH is limited to corrections with no new
public behavior, API, persistence, or security authority; MINOR covers additive
public API/features, new forward migrations/authority, and any pre-1.0
breaking cut. Breaking changes ship only in a MINOR: there is no PATCH
exception (Q8, owner 2026-10-29). Every Host-visible change since the last
release is an entry in the upgrade manifest that `@byok-sdk/client` ships, and
`bun run check:upgrade-manifest` fails a PATCH that carries a breaking entry
([upgrade manifest](upgrade-manifest.md)); behavior-only breaking changes use
author-declared `behavior:<entry-id>` entries, whose omission the snapshot gate
cannot detect. Before a Host switches versions,
the target build checks the existing local stores read-only and reports
each one as accepted, new-path-repair or rejected. Each package checks the
store it owns: `inspectDaemonStores` in client (also
`byok-agent upgrade check --store`), `inspectSqliteStore` in server and
`inspectProviderProfileStore` in keys. All three return core's
`StoreCompatibility`. Checked-in stores written by recent releases pin the
verdicts ([store compatibility precheck](upgrade-manifest.md#store-compatibility-precheck)).
The current aligned release is `0.57.0`, published on 2026-12-21. All ten public
packages continue from 0.56.0. The packed
keys `@byok-sdk/core` dependency pins the corresponding release version.

The owner's 2026-10-22 decision puts keys on the release train version from
0.28.2. Before that decision keys had its own version line, and its last
release on that line is 0.13.1. The move from keys 0.13.1 to 0.28.2 is a
version alignment, not a breaking change. The keys changes in this train are
in the CHANGELOG, as for every other package. The dependency rules do not
change: keys depends only on `@byok-sdk/core`, and no dispatch package depends
on keys.

0.57.0 is the published MINOR after 0.56.0. All ten public packages move
together and keep wire v9 and all local core SDK and hosted Postgres store
schemas (K8 ledger format 11, hosted collaboration store version 10, switch
export version 6, server SQLite, daemon journal requiring `journal_envelope_task`
from `0.43.0+`, keys profile store, and Postgres migrations) unchanged from
0.56.0. `@byok-sdk/protocol` replaces `hydrogen` with `helium` (`xhigh`) and
sets `deepseek-v4.1-flash` to `high` (`#3380`); `@byok-sdk/bot-collaboration`
publishes `./personal-host` with Linux `0600` private file device credential
custody (`#3332`), adds post-report `compact()` / `retainSettled()` and settled
`schemas` archival (`#3359`, `#3369`), splits local test Host fixtures into
`./testing/host` (`#3381`), and materializes overdue question expiry inside
`answer()` (`#3377`); `@byok-sdk/client` adds 8 per-runtime adapter subpaths,
routes observed plain stdio MCP servers through `McpLoopbackGateway` (`#3374`),
upgrades vendored OAR to `0.155.2`, and removes pre-0.43.0 daemon journal and
pre-writer Agent-home lease compatibility paths; `@byok-sdk/cloud-dataplane`
commits experimental SaaS terminal receipts and `object_reference` pins on one
Postgres transaction (`#3325`, `#3334`). The desktop reference Host and Rust
shell move together to **HostStore Schema 20** (`#3361`, explicit **Start
fresh**) and **Bridge 35** (`#3290`, `#3291`, `mcp-toolsets.json` v1 removal,
and next-message suggestions), and upgrade `nsh-design` to `0.5.1` (`#3317`).
[0.57.0 release notes](releases/v0.57.0.md) ·
[Host upgrade checklist](releases/host-upgrade-0.57.0.md)

0.56.0 is the published MINOR after 0.55.0. All ten public packages move
together and keep wire v9, local core SDK store formats (K8 ledger format 11,
hosted collaboration store version 10, switch export version 6, server SQLite,
daemon journal, keys profile store), and desktop `HostStore` Schema 19
unchanged from 0.55.0 while hosted Postgres adds forward-only migration
`0044_saas_host_store.sql` for `PostgresSaasHostStore` with no schema reset
(`#3273`, `#3287`). `@byok-sdk/cloud-dataplane` (`.` and `./runtime`) adds
`PostgresSaasHostStore` and updates `TENANT_ERASURE_TABLES`, and
`@byok-sdk/cloud/experimental/saas-host` adds multi-instance durable
coordination, pre-submit task intent recovery, first-terminal-wins settlement,
and cross-instance `revokeTenantCapability({ cancelInFlight?: boolean })`. The
desktop reference Host and Rust shell move together to **Bridge 34** (Stage A
WeCom enterprise robot Owner push routing and unified 3-vendor `needs_admin`
dual guidance across Feishu, DingTalk, and WeCom, `#3223`, `#3286`, `#3295`),
upgrade the pinned NSH runtime and Rust extensions to stable `v0.10.0`
(`138a434`, `#3294`), align the desktop and mobile Rust UI stack (`nsh-extra`
`0.10.0`, `nsh-design` `0.5.0`, `nsh-gen-ui` `0.6.0`, `fin-ui` `0.9.0` with
heatmap tokens `#3284`, `@aimpact-inc/gen-ui-host` `0.6.0`), and fix ADR-0090
figure chip, mobile wire, natural-height, and board pin bugs (`#3285`).
[0.56.0 release notes](releases/v0.56.0.md) ·
[Host upgrade checklist](releases/host-upgrade-0.56.0.md)

0.55.0 is the published MINOR after 0.54.0. All ten public packages move
together and keep wire v9, core SDK store formats (K8 ledger format 11, hosted
collaboration store version 10, switch export version 6, server SQLite, daemon
journal, keys profile store, and Postgres migrations), and desktop `HostStore`
Schema 19 unchanged from 0.54.0. `@byok-sdk/client` adds `McpRemoteOAuth.probe`
and `connectMcpHttp` (`#3265`) and vendors OAR `0.154.0` (runtime minimums
unchanged), `@byok-sdk/bot-collaboration` adds
`BotCollaboration.threadProviders(botId)` (`#3270`), whole-turn dream packing
(`DreamRecord.deferredTurns`, `OpenDream.deferredTurns`), and optional
`ContextTurn.endedAt` (`#3261`), and `@byok-sdk/cloud/experimental/saas-host`
aligns admission and adds optional `SaasHostStore.releaseTaskOwnership`
(`#3242`). The desktop reference Host and Rust shell move together to Bridge 33
(Stage A Feishu/DingTalk enterprise robot Owner push routing, address-based
custom MCP tool setup, read-only remote thread provider discovery, and
desktop-only report sharing), remove the one-shot `permissions.json` v2 reader
(`#3135`), add `BYOK_PROFILE` local profiles (`#3262`), apply ADR-0090
one-answer-one-object presentation (`#3275`), and upgrade the Rust UI stack
(`nsh-design` `0.4.1`, `fin-ui` `0.7.0`, `nsh-gen-ui` `0.5.1`,
`@aimpact-inc/gen-ui-host` `0.5.0`).
[0.55.0 release notes](releases/v0.55.0.md) ·
[Host upgrade checklist](releases/host-upgrade-0.55.0.md)

0.54.0 is the published MINOR after 0.53.0 (Dual-Host + Extension SDK
Developer Preview). All ten public packages move together and keep wire v9
and core SDK store formats (K8 ledger format 11, hosted collaboration store
version 10, switch export version 6, server SQLite, daemon journal, keys
profile store) unchanged from 0.53.0. `@byok-sdk/protocol/report-layout`
cuts over atomically to `dynamic_report.v2`, `@byok-sdk/client` adds pure-data
Host extension contracts, `DaemonOfferOptions.authorizeMcpToolCall`, and OAR
0.152.0 (Grok >= 1.0.112), `@byok-sdk/bot-collaboration` drops unused
`OutcomePorts.committed`, `@byok-sdk/core/direct-channel` adds v1 E2EE direct
channels (mobile remote preview-only), and `@byok-sdk/cloud/experimental/saas-host`
adds an experimental test-only Topology H SaaS Host entry. The desktop
reference Host and Rust shell move together to HostStore schema 19 and
Bridge 32 (`permissions.json` v2 → v3 migration retained for `0.52.0 -> 0.54.0`
cutover; `#3135` deferred to 0.55).
[0.54.0 release notes](releases/v0.54.0.md) ·
[Host upgrade checklist](releases/host-upgrade-0.54.0.md)

0.53.0 is the published MINOR after 0.52.0. It keeps wire v9. Use fresh K8
ledgers (format 11) and hosted collaboration stores (version 10), and
regenerate switch exports (version 6). The desktop Host and shell move
together to schema 18 and bridge 31. Back up schema 15 before Start fresh.
[0.53.0 release notes](releases/v0.53.0.md) ·
[Host upgrade checklist](releases/host-upgrade-0.53.0.md)

0.52.0 is the published MINOR after 0.51.0. All ten public packages move
together, keep wire v9 and keep all SDK store formats unchanged.
`@byok-sdk/server` and `@byok-sdk/cloud` move to Hono 5 (`hono ^5.0.0`), the
repository and published packages move to Apache-2.0 (#2980), and the desktop
example moves its Host SQLite store to schema 15 and its shell bridge to
version 30 (#2983). Server databases, daemon journals, provider stores, K8
ledgers, hosted collaboration stores and device pairings carry forward.
[0.52.0 release notes](releases/v0.52.0.md) ·
[Host upgrade checklist](releases/host-upgrade-0.52.0.md)

0.51.0 is the published MINOR after 0.50.0. All ten public packages move
together and keep wire v9. Removing request origin (#2938) moves the K8
ledger to format 10, the hosted collaboration store to version 9 and the
switch export to version 5. Hosts provision fresh K8 stores and retain
the old ones for rollback. Desktop permissions use schema 2, and the Host
and shell ship together at bridge version 29. Server databases, daemon
journals and device pairings carry forward.
[0.51.0 release notes](releases/v0.51.0.md) ·
[Host upgrade checklist](releases/host-upgrade-0.51.0.md)

0.50.0 is the published MINOR after 0.49.0. All ten public packages move
together and keep wire v9. One K8 format switch (ledger format 9, hosted
collaboration store version 8, switch export version 4) carries the
coordinator-and-parallel-threads Bot model (#2856), Turn ordinals (#2847)
and request origin (ADR-065). The 0.49.0 → 0.50.0 upgrade manifest records
26 breaking and 12 additive entries. K8 ledgers and hosted stores written by
0.49.x are refused and rebuilt, not migrated; wire stores and pairings carry
forward.
[0.50.0 release notes](releases/v0.50.0.md) ·
[Host upgrade checklist](releases/host-upgrade-0.50.0.md)

0.49.0 is the published MINOR after 0.48.0. All ten public packages move
together, including the first publication of `@byok-sdk/watch-worker`, and
the wire moves to v9. The 0.48.0 → 0.49.0 upgrade manifest records 19
breaking and 26 additive entries. Hosts drain wire v8 work, upgrade the Host,
server and daemons together, and start on fresh wire stores. K8 ledgers and
pi-durable replicas written by 0.48.x are refused and rebuilt, not migrated.
Provider stores carry forward.
[0.49.0 release notes](releases/v0.49.0.md) ·
[Host upgrade checklist](releases/host-upgrade-0.49.0.md)

0.48.0 is the published MINOR after 0.47.1. All nine public packages move
together and keep wire v8. The 0.47.1 → 0.48.0 upgrade manifest records
three breaking and seven additive entries. Hosts upgrade Node.js to 24.22.3
or later, re-prepare Pi inputs for 1.7.0, and explicitly allow Antigravity
print mode to continue reading quota. Existing server databases, daemon
journals, provider stores, and device pairings carry forward.
[0.48.0 release notes](releases/v0.48.0.md) ·
[Host upgrade checklist](releases/host-upgrade-0.48.0.md)

0.47.1 is the published PATCH after 0.47.0 on `release/0.47`. All nine public
packages move together and keep wire v8 and the public API, so 0.47.0 server
databases, daemon journals, provider stores, and device pairings carry forward.
The 0.47.0 → 0.47.1 upgrade manifest has zero breaking and zero additive
entries. Every `@byok-sdk/client` entry imports one shared runtime-detection
module, so admission delegation and verified detections cross package entries
(#2505), and `readHostLedger` reports a database without `host_ledger` as
`absent` / `no_table` (#2504).
[0.47.1 release notes](releases/v0.47.1.md)

0.47.0 is the published MINOR after 0.46.1. All nine public packages move
together and keep wire v8. Existing 0.46.1 server databases, daemon journals,
provider stores, and device pairings carry forward. The 0.46.1 → 0.47.0
upgrade manifest records five additive entries and zero breaking entries.
Hosts with test doubles typed as `Daemon` must add `whenCapabilitiesSettled`.
[0.47.0 release notes](releases/v0.47.0.md) ·
[Host upgrade checklist](releases/host-upgrade-0.47.0.md)

0.46.1 is the published PATCH after 0.46.0 on `release/0.46`. All nine public
packages move together and keep wire v8 and the public API, so 0.46.0 server
databases, daemon journals, provider stores, and device pairings carry forward.
The 0.46.0 → 0.46.1 upgrade manifest has zero breaking and zero additive
entries. It classifies Claude and Codex login-probe deadlines as `timeout`
instead of signed out, splits the detect budgets, skips the login probe during
task admission, and sets `ProcessType=Interactive` in the launchd plist (#2468).
[0.46.1 release notes](releases/v0.46.1.md)

0.46.0 is the published MINOR after 0.45.1. All nine public packages move
together and keep wire v8, so 0.45.0 and 0.45.1 server databases, daemon journals,
provider stores, and device pairings carry forward. The 0.45.1 → 0.46.0
upgrade manifest has two breaking entries: `pi-160-closure` (re-prepare Pi
inputs for Pi 1.6.0) and `dsh-session-log-upload-off` (SDK DSH sessions turn
off session-log upload and need a DSH build that honors it).
[0.46.0 release notes](releases/v0.46.0.md) ·
[Host upgrade checklist](releases/host-upgrade-0.46.0.md)

0.45.1 is the published PATCH after 0.45.0 on `release/0.45`. All nine public
packages move together and keep wire v8 and the public API, so 0.45.0 server
databases, daemon journals, provider stores, and device pairings carry forward.
The 0.45.0 → 0.45.1 upgrade manifest has zero breaking and zero additive
entries. It fixes the Windows user-scope service on non-elevated desktops and
scopes `inspectStoreServiceState` to the recorded Windows user (#2452).
[0.45.1 release notes](releases/v0.45.1.md)

0.45.0 is the published MINOR after 0.44.1 and the first wire v8 release.
All nine public packages move together. Upgrade both peers, provision fresh
stores and ledgers, and re-pair devices. The 0.44.1 → 0.45.0 upgrade manifest
has 12 breaking and 14 additive entries.
[0.45.0 release notes](releases/v0.45.0.md) ·
[Host upgrade checklist](releases/host-upgrade-0.45.0.md)

0.44.1 is the published owner-approved PATCH after 0.44.0. It keeps the nine
public packages aligned on wire v7 and carries six additive upgrade-manifest
entries. Hosts upgrading from 0.44.0 can reuse their stores and enrollment.
[0.44.1 release notes](releases/v0.44.1.md)

0.44.0 is the published owner-approved MINOR after 0.43.0. It keeps the nine
public packages aligned and is the first wire v7 release. A v6 peer cannot
communicate with v7. Hosts must provision new server stores and re-pair devices.
The 0.43.0 → 0.44.0 upgrade manifest has 108 breaking and 23 additive entries.
See the [0.44.0 release notes](releases/v0.44.0.md) and
[Host upgrade checklist](releases/host-upgrade-0.44.0.md).

0.43.0 is the published, owner-approved MINOR after 0.42.0. Its nine public
packages exclude archived `@byok-sdk/cloud-do` (#1959). Wire stays v6. The
archived upgrade manifest has 21 breaking and 4 additive entries, including the
`task-home-live` behavior change (#2084). Service receipts advance to version 2; Hosts must recover
pending v1 receipts with SDK 0.42.0 and repair macOS units using the same
current payload before their first upgrade. This cut adds no Postgres
migration or embedded-server SQLite schema version. See the
[0.43.0 release notes](releases/v0.43.0.md) and
[Host upgrade checklist](releases/host-upgrade-0.43.0.md). All nine packages were
published on 2026-11-14 (UTC); registry readback then reported `latest` 0.43.0 for all nine.
The publication record archived the cut manifest unchanged and started the current
manifest empty from the release snapshot.
Publication does not establish Host acceptance or production rollout.

0.42.0 is a MINOR release under this policy. It keeps wire v6,
removes the Hermes runtime adapter (#1876), introduces other breaking public
API cuts, and adds the first `@byok-sdk/bot-collaboration` publication (#1910).
The upgrade manifest from 0.41.0 has 15 breaking and 15 additive entries.
Postgres adds migrations 0038/0039, embedded SQLite moves from v8 to v9, and
keys profile stores require the explicit `migrateProviderProfileStore` for
the widened `provider_kind` CHECK set. The owner approved the MINOR and
publication followed the [release gates](https://github.com/aimpact-inc/byok-sdk/issues/1918).
See the [0.42.0 release notes](releases/v0.42.0.md) and
[Host upgrade checklist](releases/host-upgrade-0.42.0.md).
All ten packages were published on 2026-11-13; registry readback passed for all ten packages.

0.41.0 moves the wire to v6: the runtime capability
`isolation.userContext` is split into one bit per source, with no derived
field and no v5 reader. 0.40.0 is the last v5 release. See the
[wire v6 migration](migrations/wire-v6-isolation-sources.md).

0.41.0 is a MINOR release under the general policy above and the
first wire v6 release: a v5 peer cannot read v6. The upgrade manifest from
0.40.0 holds 3 breaking entries and 4 additive entries; the removed private
`#byok-pi-runtime-host-sealed` import is a further breaking change outside
the manifest. It adds no Postgres
migration and no SQLite schema change (DDL identical to 0.40.0). Keys adds the
explicit one-shot `migrateProviderProfileStore`, which rebuilds only an older
profile store written with a narrower `provider_kind` CHECK set: among
released versions, a store from keys before 0.4.0, whose set is `openai`,
`deepseek`, `anthropic` and `custom`. `inspectProviderProfileStore` reports
`migration-required` for such a store; a store written by keys 0.4.0 through
0.40.0 already has the current set and is `accepted`. See the [0.41.0 release notes](releases/v0.41.0.md).
All nine packages were published on 2026-11-09; registry readback passed.

0.40.0 is a MINOR release under the general policy above. It keeps
wire v5 and adds no `deploy/sql` migration or SQLite schema change; the hosted Bot example adds a `dream_state` table through its own store migration. See the
[0.40.0 release notes](releases/v0.40.0.md). All nine packages were published on 2026-11-08; registry readback passed.

0.39.0 is a MINOR under the general policy above, with no exception. It keeps
wire v5. The upgrade manifest from 0.38.0 holds 8 breaking entries and 5
additive entries. The release adds no Postgres migration and no SQLite schema
change. See the [0.39.0 release notes](releases/v0.39.0.md).

0.38.0 is a MINOR under the general policy above, with no exception. It keeps
wire v5. The upgrade manifest from 0.37.0 holds 1 breaking entry and 1
additive entry. The release adds no Postgres migration and no SQLite schema
change. See the [0.38.0 release notes](releases/v0.38.0.md).

0.37.0 is a MINOR under the general policy above, with no exception. It keeps
wire v5. The upgrade manifest from 0.36.0 holds 4 breaking entries. The
release adds no Postgres migration and no SQLite schema change; its Pi 1.5.0
closure migrates pi-durable replicas forward, so a deployment cannot roll
back past it. See the [0.37.0 release notes](releases/v0.37.0.md).

0.36.0 is a MINOR under the general policy above, with no exception. It keeps
wire v5. The upgrade manifest from 0.35.0 holds 3 breaking entries. 0.35.1
was prepared but never published; its fixes ship in 0.36.0. The release adds
no Postgres migration and no SQLite schema change. See the
[0.36.0 release notes](releases/v0.36.0.md).

0.35.0 is a MINOR under the general policy above, with no exception. It keeps
wire v5. The upgrade manifest from 0.34.0 holds 3 breaking entries, and
#1324 is a behavior-only breaking change recorded in the CHANGELOG. The
release adds no Postgres migration and no SQLite schema change. See the
[0.35.0 release notes](releases/v0.35.0.md).

0.34.0 is a MINOR under the general policy above, with no exception. It moves
the wire to v5. The upgrade manifest from 0.33.0 holds 2 breaking entries,
and the release adds no Postgres migration and no SQLite schema change. See
the [0.34.0 release notes](releases/v0.34.0.md).

0.33.0 is a MINOR under the general policy above, with no exception. The
upgrade manifest from 0.32.0 holds 7 breaking entries, and the release adds
Postgres migrations 0035, 0036 and 0037 and server SQLite schema 8. See the
[0.33.0 release notes](releases/v0.33.0.md).

0.32.0 is a MINOR under the general policy above, with no exception. The
upgrade manifest from 0.31.0 holds 28 breaking entries, and the release adds
Postgres migrations 0031 to 0034 and server SQLite schema 7. See the
[0.32.0 release notes](releases/v0.32.0.md).

0.31.0 is a MINOR under the general policy above, with no exception. It adds
public API and Postgres migration 0030, and it has pre-1.0 breaking cuts: the
wire v4 cutover in protocol, client, server and cloud, the SQLite store schema
v6 in server, and in client the removal of tool approval from Claude and Codex
`nativeInteractions`, which `DaemonConfig.toolAuthorization` replaces for Claude
and Pi but not for Codex. See the
[0.31.0 release notes](releases/v0.31.0.md).

0.30.2 used a one-release exception. The owner's release decisions, recorded
on issues #978 and #977 on 2026-10-25 and 2026-10-26, selected PATCH (0.30.2
instead of 0.31.0) despite the new public API, the pre-1.0 breaking public API
changes in client, core, cloud and protocol, and Postgres migration 0029.
This explicit exception does not change the general policy above or waive
validation, publication authorization, or registry readback. See the
[0.30.2 release notes](releases/v0.30.2.md).

0.30.1 used an earlier one-release exception. The owner's 2026-10-24
instruction selected PATCH (0.30.x instead of 0.31.0) despite the new public
API, the gated wire additions, Postgres migration 0028 and the pre-1.0
breaking changes in cloud, client and cloud-do. See the
[0.30.1 release notes](releases/v0.30.1.md).

0.30.0 was a MINOR under the general policy above, with no exception. It added
gated wire types and public API, and it had pre-1.0 breaking cuts in protocol,
server, cloud and client. See the [0.30.0 release notes](releases/v0.30.0.md).

0.29.0 was a MINOR under the general policy above, with no exception. It added
public API and behavior and had pre-1.0 breaking cuts in client and keys. See
the [0.29.0 release notes](releases/v0.29.0.md).

0.28.3 used an earlier one-release exception. The owner's 2026-10-22
instruction selected PATCH for 0.28.3 despite the included additive public
APIs and new public behavior, after the 0.28.1 and 0.28.2 exceptions. See the
[0.28.3 release notes](releases/v0.28.3.md).

0.28.2 used an earlier one-release exception. The owner's 2026-10-22
instruction to name the next release 0.28.2 selected PATCH despite the
included additive public APIs and new public behavior. See the
[0.28.2 release notes](releases/v0.28.2.md).

0.28.1 / keys 0.13.1 used an earlier one-release exception. The owner's
2026-10-21 instruction to continue the 0.28.1 release selected PATCH despite
its additive APIs and persistence changes. See the
[0.28.1 release notes](releases/v0.28.1.md).

The registry read of 2026-12-17 (UTC) reports `latest` 0.56.0 for all ten
packages in the 0.56.0 release, and cloud-do remains archived at 0.42.0. The
earlier published versions include 0.55.0, 0.54.0, 0.53.0, 0.52.0, 0.51.0, 0.50.0, 0.49.0, 0.48.0, 0.42.0 (2026-11-13, UTC), 0.41.0, 0.40.0, 0.39.0, 0.38.0, 0.37.0, 0.36.0, 0.35.0, 0.34.0, 0.33.0, 0.32.0, 0.31.0, 0.30.2, 0.30.1,
0.30.0, 0.29.0, 0.28.3, 0.28.2, 0.28.1 / keys 0.13.1 and 0.28.0 / keys 0.13.0. The registry publication times are 2026-10-20 (UTC) for
0.28.0 / keys 0.13.0, 2026-10-21 (UTC) for 0.28.1 / keys 0.13.1, 2026-10-22
(UTC) for 0.28.2 and 0.28.3, 2026-10-23 (UTC) for 0.29.0, 2026-10-24 (UTC)
for 0.30.0 and 0.30.1, 2026-10-26 (UTC) for 0.30.2, 2026-10-29 (UTC) for
0.31.0, 2026-11-01 (UTC) for 0.32.0 and 0.33.0, and 2026-11-02 (UTC) for
0.34.0 and 0.35.0, 2026-11-03 (UTC) for 0.36.0, 2026-11-04 (UTC) for
0.37.0 and 0.38.0, and 2026-11-06 (UTC) for 0.39.0. The tag `v0.39.0` and its
GitHub Release point to `bd437e861`, the release commit (#1494) on main. The
tag `v0.38.0` and its GitHub Release point to
`47a3ac47c`, the squash merge of #1438 on main. The tag `v0.37.0` and its GitHub Release point to `1ba3779fd`, the
squash merge of #1411 on main. The tag `v0.36.0` and
its GitHub Release point to `644cf95a2`, the merge of #1390 on main. The tag
`v0.35.0` and its GitHub Release point to
`312d5f6b6`, the squash merge of #1344 on main. The tag `v0.34.0` and its
GitHub Release point to `58658abd5`, the squash merge of #1309 on main. The tag `v0.33.0` and
its GitHub Release point to `fdf39b10a`, the squash merge of #1287 on main.
The tag `v0.32.0` and its GitHub Release point to `5f975955`, the squash
merge of #1250 on main. The tag
`v0.31.0` points to `982aa2d7`, the release commit on the branch
`release/0.31`, which is not on main. The tag
`v0.30.2` points to `b1469e5a`, the merge of #1006. The tag `v0.30.1` points
to `142acbe2`, the merge of #916. The 0.28.0 to 0.39.0
source-candidate notes are preparation history. They are not publication
records, except that the [0.31.0 notes](releases/v0.31.0.md), the
[0.32.0 notes](releases/v0.32.0.md), the [0.33.0 notes](releases/v0.33.0.md),
the [0.34.0 notes](releases/v0.34.0.md), the
[0.35.0 notes](releases/v0.35.0.md), the
[0.36.0 notes](releases/v0.36.0.md), the
[0.37.0 notes](releases/v0.37.0.md), the
[0.38.0 notes](releases/v0.38.0.md) and the
[0.39.0 notes](releases/v0.39.0.md) also hold the 0.31.0, 0.32.0, 0.33.0,
0.34.0, 0.35.0, 0.36.0, 0.37.0, 0.38.0 and 0.39.0 publication records. This read confirms registry
availability. It does not establish isolated-install qualification. A later
release needs the accepted final-commit CI artifact and separate owner
authorization.

0.27.0 / keys 0.12.0 was published on `latest` from `v0.27.0` (`cd977261`). It
was `latest` until 0.28.0.
Complete registry readback and isolated installation passed on 2026-10-17.
The owner directed publication while fixed-artifact Host acceptance (#195)
remained open. Publication does not establish that acceptance.
The train includes the Agent message draft lane (#500), Claude closing-reply
fixes (#501, PR #508), Pi dependency guidance and auth-probe tests (#507),
and the cloud-dataplane build fix (#503). The `rc` channel remains
0.27.0-rc.2 / keys 0.12.0-rc.2. See the
[publication record](releases/v0.27.0-publication.md).
It is the first wire-v3 train: `PROTOCOL_VERSION` is 3, a v2 daemon
and a v3 server do not interoperate, and devices and the Host upgrade together.
Prereleases are not registered in the v3 compatibility registry. The 0.27 line
is a MINOR: it adds public API (`executions.submit`, typed home-busy decline
codes, injected device credential backends) and has pre-1.0 breaking cuts in
protocol, client, server, cloud, cloud-dataplane and core. keys 0.12.0 is
a MINOR: `buildPiProviderProjection` now requires `runtimeEntry`, and the
pi-rpc lane receives its key over private IPC (#385). Notes:
[`docs/releases/v0.27.0.md`](releases/v0.27.0.md).

On 2026-10-12 the owner authorized npm publication of 0.26.1 / keys 0.11.1.
All nine packages were published on `latest` from `v0.26.1` (`e7f3edf2`).
The exact merge-commit push CI passed all 24 jobs. Registry readback verifies
all frozen integrities and dependency maps, and the isolated install resolves
only core 0.26.1. The train corrects client cleanup, prepared-offer races and
outbound error paths. It adds no public API, persistence schema or security
authority. keys changes its exact packed core edge to 0.26.1. Both are PATCH
releases. See the [publication record](releases/v0.26.1-publication.md) and
[release notes](releases/v0.26.1.md).

On 2026-10-11 the owner authorized stable source preparation for the eight
aligned packages at 0.26.0 and keys at 0.11.0. All nine packages target npm's
`latest` dist-tag. They are published from `v0.26.0` (`34c0e504`), and complete
registry readback passed on 2026-10-11; see the
[publication record](releases/v0.26.0-publication.md). The owner chose stable before the
end-to-end run that the rc route named. 0.26.0 adds three client changes that
no RC carried: #345 (pi `authPresent` counts a `models.json` `apiKey`), #348
(OAR 0.54.3) and #349 (a Codex resume of a missing thread fails as
non-retryable `authority`). Stable publication uses the final stable commit's
own accepted CI tarballs and does not relabel RC bytes.

The 0.26.0-rc.4 train is published on `rc`. The owner approved
0.26.0-rc.4 / keys 0.11.0-rc.4 under the dist-tag `rc` on 2026-10-10; complete
registry readback passed on 2026-10-11. rc.4 is not same-content as rc.3: it adds the
pi client fixes of PR #342 (#340 `authPresent` from pi's own login, #341 bundled
pi user extensions). The 0.26.0-rc.3 train is published on `rc` (complete
registry readback and an isolated npm install passed on 2026-10-10) and is
superseded by rc.4. The release
owner approved 0.26.0-rc.1 for the eight aligned packages and keys
0.11.0-rc.1 on 2026-10-10, under the npm dist-tag `rc`; stable follows after
end-to-end verification. 0.26.0-rc.1 was only partially published (cloud-do,
core and protocol). The owner then approved rc.2 with the same content.
rc.2 was also partially published for those three packages. The owner approved
0.26.0-rc.3 / keys 0.11.0-rc.3 and npm execution on 2026-10-10. rc.1 and rc.2
are superseded. A prerelease train
publishes every public package as a prerelease on one dist-tag, which is why
keys is also a prerelease. Before 0.26.0, `latest` was 0.25.0 / keys 0.10.0, and the
reviewed registry baseline records that prior `latest` for all nine packages. The 0.26 line is a MINOR: it adds public
API (memory-reader Attempts and the `agent-home-readers` capability,
`task.complete.finalMessage`, `agentHomeProjection` evidence, optional strict
`workspaceRoot`, `copyPiRuntimeAssets`) and has pre-1.0 breaking cuts in the
client Agent home execution lease. Protocol v2 does not change. keys 0.11.0 is
a MINOR: `runPiProviderLauncher` and `parsePiProviderLauncherOptions` are new
public API, and Pi admission refuses Anthropic profiles without the `/v1` form
and keyless `pi-durable` profiles. Notes: `docs/releases/v0.26.0.md`.

On 2026-10-09 the owner separately authorized source preparation and npm
execution for eight aligned packages at 0.25.0 and keys at 0.10.0. All nine
packages are published on `latest` from `v0.25.0` at `3278b834`, using its own
accepted main CI tarballs. Registry readback confirms exact versions,
integrities, runtime edges and an isolated npm install; see the
[publication record](releases/v0.25.0-publication.md). The published
0.25.0-rc.2 / keys 0.10.0-rc.2 remains on `rc`. Stable publication does not
relabel RC bytes or infer publication from a source version.
The 0.25 line is a MINOR: it has pre-1.0 breaking cuts (protocol v2, the
minimal-guardrails removals of ADR-037, the retired implementation-identity
package, Pi 1.1.0 and OAR 0.45.1). keys 0.10.0 is a MINOR: it adds
`requestTimeoutMs`, changes the Pi launcher grammar (`--pi-projection-dir`
replaces `--launch-binding`) and drops the implementation-identity dependency.
Notes: `docs/releases/v0.25.0-stable.md`; the published RC records remain in
`docs/releases/v0.25.0-rc.2.md` and `docs/releases/v0.25.0.md`.

The 0.24.0 train is published: npm shows all ten 0.24.0 / keys 0.9.0 packages
published on 2026-10-06, read back as `latest` before the 0.25 publication on
2026-10-09, with registry
integrities equal to the push CI `release-pack` artifact of `756eb921`. The
repository has no `v0.24.0` tag and no publication record for it.

The 0.24 line is a MINOR under this policy: it adds Host surfaces and Agent
memory intents, and now also includes the Node 24.15.0 floor, Codex app-server
cut, removed Claude approval API, SQLite v4 and V2 runtime-plan/launch boundary.
It is not an all-additive upgrade. The original keys PATCH rationale no longer
fits the source: keys adds the durable launcher entry/API, its Node floor
changes, and its identity dependency introduces external-CLI authority and V2
launch records. The approved independent MINOR is keys `0.9.0`; its manifest,
lock workspace record and exact packed core/identity edges follow that decision.
See [0.24 release and migration notes](releases/v0.24.0.md) for exact source
evidence, package set, cutover/rollback and the distinct SDK/Host acceptance gates.

The 0.23.0 train is published (see below). It adds sealed remote provider
provisioning (see "Sealed remote provider provisioning" below). keys 0.8.0 is a
MINOR: it adds credential custody and sealed provisioning authority and makes a
pre-1.0 breaking change to `ProviderProfileStore`, which now requires the
custody methods. Sealed requests now require `expectedEnrollmentRevision` and
`expectedPlacementRevision`. Both packed workspace edges (core and
implementation-identity) must resolve to 0.23.0. Notes:
`docs/releases/v0.23.0.md`.

The 0.22.0 train is published. It carries official Pi 0.87.1,
wire/record 7, envelope v4 and the complete Host-owned systemPrompt contract.
keys 0.7.0 is a MINOR even though its own source is unchanged since v0.21.0:
its credential launcher consumes implementation-identity's changed strict
nativeProvenance schema and rejects the retired fork binding. That changes
accepted security authority, which PATCH excludes. Both packed workspace
edges (core and implementation-identity) must resolve to 0.22.0.
`@byok-sdk/implementation-identity` was later retired under
[ADR-0037](adr/ADR-0037-minimal-guardrails.md) rather than merged into core.

The last train the registry has confirmed is `0.25.0` with keys `0.10.0`,
published and read back as `latest` on 2026-10-09 from the `v0.25.0` tag
(`3278b834`). Before it, 0.24.0 / keys 0.9.0 shipped on 2026-10-06 from
`756eb921` by artifact integrity and has no `v0.24.0` tag. The earlier
0.23.0 / keys 0.8.0 shipped on 2026-09-28 from the `v0.23.0` tag
(`bcf65a3f`). The registry, not this document, is the
authority on what has shipped — read it back with `npm view @byok-sdk/core version`
and `npm view @byok-sdk/keys version`.

The public package set is exactly ten packages: the nine aligned train
packages `@byok-sdk/core`, `@byok-sdk/protocol`, `@byok-sdk/client`,
`@byok-sdk/server`, `@byok-sdk/cloud`, `@byok-sdk/cloud-dataplane`,
`@byok-sdk/market-data`, `@byok-sdk/bot-collaboration` and
`@byok-sdk/watch-worker`, plus `@byok-sdk/keys`. From 0.28.2 all of them
carry the same version. `@byok-sdk/bot-collaboration` (K8, #1845, #1910)
was first published in 0.42.0; the standalone timeline-fold package was
folded into `@byok-sdk/cloud` and retired in #3071.
`@byok-sdk/implementation-identity` is retired: the SDK no longer attests
executables, and no later train publishes it. Every other workspace package is
private. Starting with 0.21.0 the unscoped `byok-sdk` namespace umbrella is
retired (ADR-035): consumers install and import the scoped packages directly,
and no empty umbrella, alias package or dual export replaces it.
`@byok-sdk/testkit` is private and serves only the private conformance suite.
Versions already on the registry for both packages are immutable history, not
a maintained compatibility path.

## Local Agent application release authority

The Local Agent application release is an observability identity, separate
from the BYOK wire protocol version, advertised capabilities, and the detected
Pi/Claude/Codex executable versions. An SDK embedder must pass one canonical
strict-SemVer `LocalAgentReleaseIdentity` when it constructs a daemon. The
daemon validates and copies it once, keeps it immutable for that process, and
projects the same value through `Daemon.status()` and the authenticated local
control status. It never derives the value from a runtime version, package
path, lockfile, owner-record schema, or network lookup.

The official `byok-agent` CLI receives its identity from the client package
manifest at build time. CLI JSON config cannot author or override that field.
`byok-agent --version` is a zero-state readback: it needs no config, user store,
runtime probe, network, or daemon. `byok-agent status` reports both the invoking
CLI release and, when reachable, the running daemon release, so a mismatch is
observable without becoming a gate. An older local-control peer that predates
the field is rendered as `unknown`; the CLI does not infer a replacement.

The same version is projected as optional `clientVersion` in the authenticated
`conn.hello` snapshot and hosted presence. The self-hosted server retains the
value in its device/presence projection and exposes it through `machines.list()`;
omission remains legacy/unknown and is never replaced by a server-inferred
version.

Whether a release can run is decided by wire-protocol compatibility and the
capabilities/runtime/toolsets required by the concrete action. Being behind a
host's Latest release is only an operator-facing update signal; it must not
block start, pair, connect, or work the daemon is otherwise capable of doing.
The release identity contract does not add Latest fetching, a
minimum-supported-version policy, or self-update behavior; U3's observation
projection below is not a release gate.

## Embedded SQLite device and receipt authority

The explicit SQLite composition persists device enrollment, capabilities and
request receipts and bounded approval timelines alongside six coordination interfaces. Pairing, authenticated
lookup, revoke and same-machine replacement share the durable device directory.
Device IDs are globally tenant-unique. Presence, nonces and unredeemed pairing
codes remain process-local; no runtime or TaskHandle is reconstructed. Embedded
`tasks.events` attaches a new feed to a task that is still live after a restart;
the feed starts with the task's current state read back from the stores, after
its pending plaintext approval request, and does not reconstruct earlier events.

File-backed SQLite has one owner: the actual database handle sets
`PRAGMA locking_mode=EXCLUSIVE` before WAL initialization. A second open waits
for the existing 5-second busy grace, then reports `SqliteOwnershipError`
(`SQLITE_DATABASE_OWNED`). The lock lasts until `await server.close()` or process
exit, including SIGKILL; no sibling ownership file or WAL shared-memory file is
needed. External readers and writers must wait for the owner to close. Symlinks
use SQLite's file identity; database files with multiple hard links are refused
before open because their WAL paths cannot share recovery authority.
`close()` is the only server shutdown API; the synchronous `stop()` is removed.
The upgrade must stop all older owners and external SQLite connections before
starting this owner, with no parallel sibling-lock path. Schema and wire formats
were unchanged by the owner-lock refactor; see the schema version policy below and the server README.

Schema v6 adds a durable approval timeline. Only newly created databases and
existing v6 files are supported; versions 1–5 and unknown versions fail closed
without adoption. There is no migration selector. Preserve an old database and
explicitly choose a new state path and enrollment; never rewrite version markers
or delete history to bypass the fence. Required approval columns and composite
primary key are checked on open; missing authority is an error, not an empty tail.

SQLite persists the existing `ApprovalTimelineStore` authority with the same
bounds as every adapter: at most 50 observations and 1 MiB of serialized
observations, the oldest evicted first and the pending request never. One
event is at most `MAX_APPROVAL_EVENT_BYTES`. An open timeline does not expire;
it closes with its task's output and expires ten minutes after that instant
(#1113 A3). Requests, resolutions, source IDs, revisions and dropped count
survive reopen. Reopen and exact replay do not renew the deadline. Snapshots,
statistics, host decisions and the `tasks.events` state seed read this same
authority, without startup reconstruction or device resend. Expired tails
remain absent; this is not a durable audit log. Host resolve compares the observed
source/revision and appends its decision within the same SQLite transaction.

Receipts use tenant/key first-write-wins and have no TTL/deletion path; mailbox
retention cannot remove the delivered/immutable/terminal facts. Receipt columns
and composite primary key are validated on open. Capacity exhaustion is an
error; deleting identity fences is not a quota strategy.

Offer and terminal receipts hold wire bytes, and a wire v4 build reads only v4
bytes. There is no receipt migration: a store a wire v3 build wrote is not
supported, and a v4 deployment starts from a new store (owner decision,
2026-10-27: no deployment holds wire v3 data). See
[the wire v4 upgrade note](releases/925-wire-v4.md).

### Bot turn outcome fragments and routine time points

`@byok-sdk/protocol` publishes the `bot-turn-outcome.v4` action fragments. Each
fragment is a schema inside the result-document subset. The Host composes the
final schema for one execution, fills every id `enum` (roster, slots,
routines, threads, providers, time zones) and freezes it in the offer as
`terminalProjection: { mode: 'result-document', contract: 'bot-turn-outcome.v4', schema }`.
The daemon validates the outcome against that frozen schema, as for every
result document, and then runs the stateless rules of the `bot-turn-outcome.v4`
contract (#1374, #1375, #2856, #3021): a violation refuses `submit_result`, so the model
corrects it in the same Turn. Checks that read Host state, and application,
stay with the Host. Only v4 exists (ADR-057, #2856, #3021). A contract
id that starts with `bot-turn-outcome.` and that this build does not implement
(`unknownSdkResultContract`) fails closed: the daemon declines the offer with
`result_contract_unknown` before claim, and `validateResultOutcome` returns
`contract-unknown`.

The outcome root is a closed object. Each action kind is one optional property;
`{}` means no actions. Every array has `maxItems` and every string has
`maxLength`. `maxLength` counts code points. A code point is at most 6 bytes of
canonical JSON, a finite number at most 25 bytes and an integer at most 24
bytes. `composeBotTurnOutcomeSchema` computes a conservative upper bound with
`resultOutcomeMaxBytes` and refuses a schema whose bound exceeds
`RESULT_OUTCOME_MAX_BYTES`, so every outcome that the frozen schema accepts fits
the K7 cap. The bound is not always attained, and a schema can have no valid
instance as large as its bound. A confirmable-action draft is a
Host schema with a finite bound of at most 16 KiB in the same measure. This
static budget is a product contract; K7 still rejects any oversized outcome at
`submit_result`. New objects in one outcome use
Host-offered `localId` slots, so references to them are enum members. Offered
fragments are role-split: a `main` coordinator Turn receives routing and
scheduling actions (`open_thread`, `message_thread`, `forward_to_thread` on
non-forwarded owner `user` Turns, `ask_user`, routine actions, `react`, `retitle_thread`,
`retarget_thread`, `status_note`), omits `open_thread` and `retarget_thread`
when the available `providers` enum is empty (capped at `PROVIDER_ENUM_MAX = 16`,
thread targets capped at `BOT_TURN_OUTCOME_LIMITS.threadTargetsMaxItems = 16`),
and omits `continue_thread` and `confirmable_action`. A Main Bot on
an owner-authority `main` Turn additionally receives `team_note`.
A worker-thread Turn (`owner`, `bot`, `routine`, `watch`) receives
`continue_thread` (self-continuation on the same thread and root, ADR-0083),
`ask_user`, `confirmable_action`, `react`, and `status_note`,
and omits `message_thread`, `forward_to_thread`,
`retitle_thread`, and `retarget_thread`. A `watch` hit Turn receives only
`ask_user`, optional `open_thread` (when `providers` is non-empty),
`status_note`, and reply (ADR-059 D7).
No role receives `resolve_thread`: only the owner and the Host's idle auto-close
close a thread (ADR-057 D7).
The subset has no `pattern`, `uniqueItems` or `minProperties`, so the contract
rules cover what the schema cannot say. They refuse model text that is blank
after `trim()` (outside a confirmable-action draft); a repeated `ask_user`
option id, `open_thread` localId, or `cancel_routine` id. They refuse an `ask_user`
`single_choice` whose `recommended` is absent from `options[].id`,
an update that changes no field, and a schedule that
`checkRoutineSchedule` refuses. Each issue names the rule and a JSON Pointer to
the later repeat or the faulty item. The Host checks the rest, for example
permissions, budgets, provider availability, archived Bots and occupied slots,
when it applies an outcome, and reports a refused action in the next ContextPack.

v4 removes direct Bot management (`create_bot`, `update_bot`, `delete_bot`,
#3021) and cross-Bot delegation (`delegate`, `cancel_delegation`, #3049 /
ADR-0083), adds single-thread `continue_thread`, and keeps the coordinator and
thread actions of
[K8 Bot threads](#k8-bot-threads-2712) (ADR-057 D5, ADR-064 D4):
`open_thread` carries 1 to 4 closed items
`{ localId, title, request, provider, reason }` (`localId` from Host slots
`new_thread_1`..`new_thread_4`, `title` ≤ 80 code points, `request` ≤ 1 000,
`provider` from the Host's currently available provider enum of at most
`PROVIDER_ENUM_MAX = 16` entries, `reason` ≤ 80). `message_thread` (`main` only)
carries 1 to 4 closed items `{ threadId, text }` (`threadId` from the `main`
thread-overview enum of at most 16 entries, `text` ≤ 1 000). `forward_to_thread`
(`main` on non-forwarded owner `user` Turns) carries 1 to 4 items
`{ messageRef, threadId, note? }`: `messageRef` is from the Turn's own input
ids, `threadId` shares the same ≤ 16 thread-overview enum, and `note` is at most
300 code points (whole-message quote only; no excerpting). The protocol keeps
the optional `resolve_thread` field (closed `{ threadId, evidence }` items with 1 to 3
evidence entries, ADR-0082), but K8 offers
it to no role and refuses any item a model returns with `not_own_thread`.
`retitle_thread` (`main` only) carries 1 to 4
items `{ threadId, title }` (`title` ≤ 80). `retarget_thread` (`main` only)
carries 1 to 4 items `{ threadId, provider, reason }` (`provider` from the same
≤ 16 provider enum, `reason` ≤ 80). `ask_user` (`single_choice`) requires
`recommended` matching an option `id` and accepts an optional per-option
`consequence` (non-blank, ≤ 200 code points). `react` carries 1 to 3 items
`{ messageRef, emoji }` against up to 16 live human (owner `user`) input refs of
the Turn's own thread, where `emoji` passes `isReactionEmoji` (one RGI emoji
grapheme of at most `REACTION_EMOJI_MAX_BYTES` = 32 UTF-8 bytes). `status_note` is optional non-blank text of at most 120 code points.
`continue_thread` (worker threads only, ADR-0083) is a closed object
`{ request }` where `request` is non-blank text of at most
`BOT_TURN_OUTCOME_LIMITS.continueThreadRequestMaxLength` (1 000 code points),
exposed by `botTurnOutcomeFragments.continueThread()`, `ContinueThreadAction`
and `BotTurnOutcome.continue_thread`. The stateless rules
refuse blank text fields, repeated `open_thread` `localId`, repeated `threadId`
in `message_thread`/`resolve_thread`/`retitle_thread`/`retarget_thread`,
repeated `(messageRef, threadId)` pairs, invalid `react` emoji
(`invalid-emoji`), and repeated `(messageRef, emoji)` pairs
(`duplicate-reaction`).

A routine schedule is structured. `minute` (0-59) and `hour` (0-23) give one
local time. `daysOfWeek` (1 to 7 of `mon`, `tue`, `wed`, `thu`, `fri`, `sat`,
`sun`) limits it to those weekdays. `dayOfMonth` (1-31) limits it to that day
of each month; with `month` (1-12), to that day of that month only. With no
day field, the schedule runs every day. `daysOfWeek` and `dayOfMonth` never
appear together, and `month` needs `dayOfMonth`. The fragment is one closed
object with each field's type, range and enum, so the schema refuses an
out-of-range value. The field combinations, repeated weekdays and dates a month
never has are contract rules (`checkRoutineSchedule`, #1375).

Schema budget rule. `composeBotTurnOutcomeSchema` reports `not-subset`,
`schema-over-budget` (the schema is above `RESULT_SCHEMA_MAX_BYTES`) and
`over-budget` (the outcome bound is above `RESULT_OUTCOME_MAX_BYTES`) apart.
The Host first offers only the fragments and objects that the execution needs.
If the schema is still too large, the Host blocks the execution with a visible
reason or runs a defined batch selection before the offer is frozen. It never
removes authorized ids from an enum silently.

`@byok-sdk/protocol` publishes `checkRoutineSchedule` and
`nextRoutineOccurrence(schedule, now)`. `checkRoutineSchedule` refuses a
malformed schedule (`schedule_invalid`), a date that the month never has, such
as April 31 (`schedule_unreachable`), February 29, whose next occurrence can be
eight years away (`schedule_beyond_horizon`), and an unknown zone
(`tz_invalid`). A repeated weekday is `schedule_invalid`. `nextRoutineOccurrence`
throws `RoutineScheduleError` (code `routine_schedule_invalid`) for a schedule
that `checkRoutineSchedule` refuses. `tz` is an
IANA zone name known to the engine's Intl data. Offset spellings are refused
by the name shape or by Intl. For example, `+08:00` fails the name check;
`UTC+8` is refused by Intl. `Etc/GMT+8` remains a valid zone name.
`now` is a safe-integer epoch millisecond in
[2000-01-01T00:00Z, 2200-01-01T00:00Z); other values throw `RangeError`. The
function returns the first instant strictly after `now` at which the zone's wall
clock shows a matching whole local minute, or null when none falls within
`ROUTINE_HORIZON_MS` (368 days, a product horizon chosen from measured tz data).
A skipped local time moves later by the gap; a repeated local time takes the
earlier instant. Resolution uses offsets within one day. It assumes a gap of
at most one day and at most one offset change in that window. The functions
read no clock and need full ICU time-zone data.

K4, the daemon, the embedded server, the wake queue and the hosted cloud do
not interpret recurring schedules; they never call these functions. The one
component that interprets a check calendar is `@byok-sdk/watch-worker`, inside
the user's own Cloudflare Worker, for numeric watches under the rules of
[Numeric watches](#numeric-watches-adr-059) (ADR-059). Host code calls the
routine functions, on the device in Topology L, and passes only
instants to `server.wakes.schedule`. They never pass null to it. Recommended wake key:
`<routineId>:<version>:<t>`, where `version` and `t` are canonical decimal safe
integers parsed from the right. An occurrence is identified by
`(routineId, version, t)`; its trigger is decided once and stored. The Host
offers time zones as an enum of canonical names, and the instant that the
device Host computes is the one it schedules. A successor outside the wake
limit stays in the Host outbox and is retried; a null successor is a visible
stopped state, not a silent stop.

The K4 Host execution core (`@byok-sdk/server/execution-core`) keeps a bounded diagnostic history of
ignored routine wake deliveries in `LedgerState.ignoredWakes`: unknown keys,
missing or inactive routines, and keys without a matching current reservation.
The newest 128 observations contain only a timestamp, closed reason code and
SHA-256 key digest, never the raw key or payload. This history grants no execution
or deduplication authority; committed occurrence replay and current scan wakes
keep their existing behavior. Non-current `host-scan:` keys use `stale_scan`.
K4 also accepts Host-job routine definitions with registered synchronous
or asynchronous handlers. Slot admission and pending work commit before the handler;
its JSON summary and optional Agent intent commit atomically afterward. A summary-only
result records an occurrence without an Agent execution. Failures retain pending work
and reject the drain; recovery retries it with the same occurrence identity. External
Host effects require occurrence-key idempotency across crashes. Pause/completed stop
new slots, not admitted jobs. The core runs inside the Host; it is not an SDK scheduler.
See the [K4 Host job contract](host-execution-core.md#host-jobs-and-execution-free-occurrences).
K4 `updateRoutine` changes a routine version in place. The version must be
`max(current, pending) + 1` with the same destination and Host job type, and an
exact replay does nothing. The ledger keeps the current definition and one
`pending` version; the Host service keeps the version history. The pending
version replaces the current one when the routine is active, no occurrence of it
is unsettled and no reserved old slot is due (the pure `versionSwitchDue`). While
a version is pending, the old chain gets no new slot, and admitted work finishes
with the version that admitted it. See
[K4 routine versions](host-execution-core.md#routine-versions).
K4 also accepts `hostOccurrence` routine definitions. A registered synchronous
hook writes Host state in the transaction that records the occurrence: both
persist or neither does, a replay does not call the hook, and a throw or a
thenable rolls the occurrence back. The occurrence stays unsettled until the
Host calls the exported `promoteOccurrence`, which adds intent
`occurrence:<key>` to the FIFO, or `concludeOccurrence`. A newer slot makes a
later promotion settle as `superseded`. `OutcomeTransaction.routines` runs
`create`, `update` and `lifecycle` in the outcome commit with the same rules as
the core methods. See
[K4 Host occurrences](host-execution-core.md#host-occurrences).

### Numeric watches (ADR-059)

A watch tells the owner when one number meets one condition, without spending
model tokens and while the device is off. Checks run only in a Worker deployed
to the user's own Cloudflare account; there is no local polling path and no
"run on this device" option. A user who does not connect Cloudflare uses an
ordinary scheduled routine instead.

`@byok-sdk/protocol/watch` owns the numeric Watch contract, including the
source channels from ADR-063.

- `WatchConfig` has `title` (≤ 80 code points, used by the standing thread),
  `source { id, params }`, `condition`, `sustain` (1–10), and `cooldown`
  (15m–7d). Pull configs require `every` and `window`. Push configs forbid
  both fields. The shared `stepCondition` evaluates `lt`/`lte`/`gt`/`gte`
  (edge-triggered, re-armed after `sustain`
  unsatisfied checks), `crosses` (`direction` up/down; starts disarmed, so a
  value already past the threshold at creation does not fire), `changes`
  (`minDelta > 0` against the previous check) and `pctMove` (`pct > 0`, against
  the previous check or the first check of the local trading day).
  `every` and `cooldown` are closed vocabularies (`WATCH_INTERVALS`,
  `WATCH_COOLDOWNS`); `every` is never below the source's `cadence`, and a
  `daily` source takes only `"release"`.
- `WatchSourceDescriptor` declares a top-level IANA `tz`, closed `params`,
  required Worker secret names, a byte cap and a `channel`. The `do_alarm_pull`
  channel declares `cadence`, a calendar (weekdays, up to four local sessions,
  and an optional holiday table) and `release` for daily sources. The
  `signed_vendor_push` channel declares a vendor ID, signature scheme, event
  ID strategy, replay window (60–3,600 seconds, default 300) and clock skew
  (5–300 seconds, default 60). Templates supply both window values. Global
  Ed25519 or ECDSA P-256 keys require a signed recipient binding. HMAC-SHA256
  and per-endpoint public keys declare `currentSecret` in `descriptor.secrets`
  and may declare a separate `channel.auth.previousSecret` for rotation.
  `watchManagedSecrets` returns the names custody can manage, including that
  optional slot.
- `checkWatchConfig(config, catalog)` is the only config validator: the Host
  calls it when it builds a card and when it applies an outcome, and the
  Worker calls it on every admin write. `watchDraftSchemas` derives the
  `watch_create` / `watch_update` / `watch_pause` / `watch_resume` /
  `watch_remove` draft schemas from the same catalog.
- `nextWatchCheck` schedules pull watches on trading days
  only, inside the sessions (narrowed by a configured window), at points
  aligned every `every` from the first session start, once after `release` for
  a daily source. After the holiday table's last year it answers `expired`:
  the watch stops with `calendar_expired`. Push watches have no scheduled
  check. `analyzeWatchUpgradeImpact` skips their calendar evaluation, checks
  required secret readiness, and reports changing an existing source's
  channel as breaking when the stored config no longer validates.
- `projectWatchUsage` is the deterministic usage estimate for one full trading
  day of pull watches: checks, hit bound, alarms, Durable Object row writes and requests, and
  their share of Cloudflare's published free tier (`CLOUDFLARE_FREE_TIER`),
  warning at 80 %. `pushWatchCount` reports configured push watches. Their
  traffic depends on the vendor. Accepted push evaluations count in observed
  `usage.checks`, with their writes in `usage.rowWrites`. `usage.alarms`
  counts Durable Object alarms only.

`@byok-sdk/watch-worker` is the Worker template. `createWatchWorker({ sources })`
returns the Worker handler and the `WatchHub` Durable Object class. A
`WatchSourceBinding` pairs a descriptor with its configured channel.
`jsonNumberPullChannel(spec)` performs an HTTPS GET of a URL fixed by the
template builder, reads one finite number at a JSON Pointer, and can send a
named data secret in a header. Watch params only fill URL placeholders.
`WatchPushChannel` adapts a vendor's signature format and extracts numeric
events. One Worker and one SQLite `WatchHub` instance serve one Host binding.
The instance is named by the binding ID and its `generation`.

- **Scheduling.** The hub keeps one Durable Object alarm at the earliest next
  check of its active watches and deletes it when none is due, so an idle
  account spends no invocations and no Cron Trigger. One alarm runs at most
  `WATCH_CHECKS_PER_ALARM` (40) due checks and immediately re-arms for the rest.
  A check is one external subrequest and one row write; a hit adds one inbox
  row. A failed read records its error on the watch row and is not retried in
  the same invocation.
- **Inbox.** Hits wait in the inbox until the Host acknowledges them. Each
  watch holds at most `WATCH_INBOX_PER_WATCH` (16) unacknowledged hits; at that
  count it stops checking with `inbox_full` and resumes after an ack. A hit is
  identified by `(bindingId, generation, seq)`; `seq` is monotonic within a
  generation even after the inbox empties.
- **Signed vendor ingress.** `POST /v1/push/<sourceId>` accepts signed JSON
  from a registered push source. The Worker caps the raw body and verifies
  the signature and timestamp before contacting the Hub. Global Ed25519 and
  ECDSA P-256 public keys are pinned in the template by key ID and require a
  signed recipient that matches the Worker URL or a custody-provisioned
  recipient ID. The Hub deduplicates events in `push_dedupe` before evaluating
  matching active watches. A sealed generation, including a new generation
  awaiting restoration, returns `503 generation_sealed` with `Retry-After: 5`
  before writing dedupe or inbox rows. Push watches have no alarm and resume
  evaluation when an inbox acknowledgement clears `inbox_full`. The Hub stores only
  numeric readings and event hashes from the push. Public requests count
  toward the Worker's quota, including requests rejected before the Hub.
- **`watch-inbox.v1`.** `GET /v1/inbox?after=<seq>` (≤ 64 hits, ascending,
  each with its `generation`), `POST /v1/inbox/ack { through }` and
  `GET /v1/status` (`inboxProtocol: 1`, `templateDigest`, daily counters and
  each watch's run status) are a fixed wire contract that does not change with
  the template, and so are the two admin handoff routes
  `POST /v1/generation/seal` and `POST /v1/generation/resume`
  (`{ generation }` in, `{ generation, sealed, latestSeq, pending }` out);
  changing them is a new contract version and a new ADR.
  `POST /v1/dry-run { config }` fetches and evaluates a pull config once and
  stores nothing. It refuses a push config with `400 watch_dry_run_unsupported`.
  Admin writes cap signed push subscriptions at 32 per `(sourceId, params)`,
  including paused watches. An excess write returns `409 watch_push_fanout_limit`.
  `GET /v1/doorbell` is a hibernating WebSocket that only carries
  `{ latestSeq }`; hits move only through the inbox read.
- **Credentials.** Cloudflare account authentication follows the native CLI
  sign-in and device-code-first policy (ADR-058 D5): the pre-installed `cf` CLI
  manages account login itself (not Wrangler's), defaulting to
  `cf auth login --no-browser` so the app shows the authorization link, one-time
  code and QR code for approval on a phone or another computer across desktop,
  headless and cloud Hosts (with local browser `cf auth login` as a convenience
  option when available, and `CLOUDFLARE_API_TOKEN` for unattended CI only).
  Users never create or paste Cloudflare API tokens, and neither the app, the
  SDK nor the model sees Cloudflare account credentials. The Host holds one
  Worker credential, its generated `inbox key`, writing only its SHA-256 hash as
  a Worker secret via `cf`. The `inbox key` reaches only the five routes above.
  Admin writes (`PUT` / `DELETE /v1/watches/<id>`) and the handoff routes need
  the `admin key`, which stays in the OS credential store alongside data-source
  API keys under `byok-cloudflare-custody` and is written directly as a Worker
  secret via `cf` without entering Host memory or model context; an inbox key on
  an admin route is refused.

The Host reads hits outbound only (`@byok-sdk/watch-worker/inbox`): it reads on
start, on every doorbell and after every reconnect (backoff 1 s to 5 min),
commits the hits in its own write transaction and only then acknowledges them.
A lost ack makes a re-read that deduplicates on the hit identity. A page from
another binding or generation is refused whole. When `/v1/status` reports a
template digest other than the one the Host ships, the connection is
`upgrade_needed`: the Host reads and acknowledges the inbox and reads status,
and refuses dry runs and watch changes. Topology H is outside the Watch contract.

The custody and deployment operations run under `byok-cloudflare-custody`
(ADR-058 D5). Worker deployment, template upgrades, inbox-key rotation and
Worker secret writes and deletions invoke the pre-installed `cf` CLI with the
user's `cf` login. The CLI uses Node to load `cloudflare.config.ts`.
Watch admin HTTP writes (`writeWatch`, `removeWatch`,
`sealWatchGeneration`, `resumeWatchGeneration` from
`@byok-sdk/watch-worker/custody`, corresponding to `PUT` / `DELETE
/v1/watches/<id>` and generation seal/resume) authenticate with the
custody-held `admin key`. Custody holds only data-source API keys and the
Watch Worker `admin key`. Every receipt is free of secrets. A connect that
fails after its upload may have landed is `connect_incomplete`, naming the
script (`watchScriptName(bindingId)`); any other connect error created
nothing. The Host keeps its pending binding record
on `connect_incomplete` or when the role gave no receipt, shows that script
name, and starts no second connect until the owner clears the record after
deleting the Worker in the dashboard. A template upgrade hands one generation to the next in this
order, and Durable Object state is never migrated:

1. **Seal.** `sealWatchGeneration` seals the old generation: its hub deletes
   its alarm, starts no check and so writes no hit. A check already reading
   finishes and commits its hit first; the seal answers only after it, so the
   `latestSeq` it reports is final. Sealing is idempotent.
2. **Final drain.** The Host reads the old inbox until a page is empty,
   committing each page before acknowledging it.
3. **Switch.** The custody role seals again and uses `cf` to deploy the next
   `generation` (a new, empty hub) only when the old one is sealed with no
   unacknowledged hit. A generation with pending hits is refused with
   `generation_not_drained`. The Host writes the new generation into its
   binding record on the receipt.
4. **Restore and resume.** The new hub starts sealed, accepts watch writes,
   and keeps pull alarms and signed push evaluation stopped. The role
   rewrites every non-removed watch from the Host's ledger. The Host then
   calls `resumeWatchGeneration` for the new generation, including when the
   ledger has no watches, and reads its inbox from cursor 0. The binding record
   retains the watches left to write and keeps an empty restore list until
   resume succeeds. Refresh or restart retries the pending work on the same
   generation. A new connection starts at generation 1 and can evaluate
   watches as soon as they are written.

After the switch the old hub never checks again; it deletes its watch rows
only when it is sealed with an empty inbox, and otherwise deletes nothing, so
redeploying that generation recovers any unacknowledged hit. When the upload
fails the Worker still serves the sealed, drained old generation: the role
retries step 3 or calls `resumeWatchGeneration`, and the old generation
checks again from its watches' due times. When the upload landed but its
answer was lost, resuming the old generation fails with `generation_mismatch`
and retrying step 3 uploads again and returns the receipt. A generation route
changes the hub only when the Worker serves exactly the generation it names.

Usage disclaimer, shown on the connect card, on every create and update card
and under the watches heading: usage is estimated from Cloudflare's published
free tier, not measured, and Cloudflare may change it; the binding limits are
per-invocation CPU (10 ms), 50 external subrequests per invocation and the
Durable Object daily 100,000 row writes and 100,000 requests; over the free
tier Cloudflare stops the service until the daily reset at 00:00 UTC, and hits
already in the inbox are kept; whether to subscribe to a paid plan is the
user's decision. The Bot never suggests subscribing.

### K8 watches (ADR-059, ADR-063)

In `@byok-sdk/bot-collaboration` a watch is a K8 record, not a K4 routine. A
Topology L Host passes `BotOptions.watches` (`WatchOptions`): its template's
`catalog` (checked with `checkWatchCatalog`), a synchronous `facts()` that
returns the connection (`none`, `connected` or `upgrade_needed`), each catalog
secret's state (`in_worker`, `in_custody` or `missing`), the last validated
`/v1/status` and `bots`, the Bots the owner lets use the connection,
`hostBranches`, the Host's own confirmable actions that use the connection, and
`dryRun(config, signal)` on the bound Worker (`dryRunTimeoutMs`, default 30 s).
A Bot outside `bots` sees a Host without watches (ADR-059 D14): no watch
guidance, no ContextPack `watches` section, no `watch_*` branch and none of the
`hostBranches`; a `watch_*` proposal frozen before its Bot was turned off is
refused `watch_not_enabled`. Hit Turns of its existing watches still run. A Topology L Host that reports the
connection `unsupported` is refused with `watch_topology_unsupported`.

- **Records.** `Watch { id, botId, threadId, version, config, state, createdAt }`
  with `state` `active`, `paused` or `removed`. Each watch has one standing
  thread with origin `watch` (`watchThreadId(botId, watchId)`), titled by
  `config.title`; an update renames it. A Bot has at most `BOT_WATCH_MAX` (8)
  watches that are not removed, counting creates waiting for their dry run or
  their owner's decision (`watch_limit`). A removed row stays removed; a write
  with a version below the row's is ignored. K8 does not store the Worker's
  run status: `facts()` supplies it at each read.
- **Proposals.** Creating, updating, pausing, resuming and removing a watch are
  write operations that default to `ask` via the existing confirmation card
  (ADR-058 D1, ADR-059 D9). The `watch_create`, `watch_update`, `watch_pause`,
  `watch_resume` and `watch_remove` confirmable branches are K8's own. A Host
  offer that names one is refused at construction. Those watch branches and
  Cloudflare-dependent Host branches are offered only while the connection is
  `connected`, never on a watch Turn, and the watch draft schemas come
  from `watchDraftSchemas`; non-watch Host confirmable branches (such as the
  desktop Host's `create_bot`, #3021) remain offered on thread Turns regardless
  of watch connectivity. When a Turn proposes one, K8 runs
  `checkWatchConfig`, refuses `watch_secret_missing:<name>` for a required
  `source.secrets` entry that is not `in_worker` (optional rotation
  `previousSecret` is not required), refuses `watch_push_fanout_limit` when
  more than `WATCH_PUSH_FANOUT_MAX` (32) non-removed push watches would share
  one `(sourceId, params)`, and refuses `watch_not_found` for a watch the Bot
  does not own. For a `do_alarm_pull` source, a create or update is dry-run once
  on the Worker outside the transaction; the card carries the config, the pull
  preview (value, data time, whether the condition holds, next check) and the
  `projectWatchUsage` estimate, while a failed dry run records
  `watch_dry_run_failed:<code>` (`watch_dry_run_timeout`, `watch_unreachable`
  without a code) as a rejected action. For a `signed_vendor_push` source, K8
  skips `/v1/dry-run` without fabricating a reading and builds the card directly
  with the push endpoint path, verified secret readiness and the usage estimate
  (`pushWatchCount`). A pause, a resume or a remove gets its
  card at once. A confirmed card writes the watch row in its settle
  transaction; the Worker admin write runs through the custody role.
  `Settings › Connectors › Cloudflare` shows the sign-in state from
  `cf auth whoami` with login (defaulting to `cf auth login --no-browser`
  device-code flow), re-login and sign-out controls, data-source and push
  verification secret custody forms (including optional `previousSecret`
  deletion after rotation), push webhook URLs, usage disclaimer (including the
  100,000 daily Worker request allowance and disconnect/reconnect recovery if a
  push URL leaks) and the device-wide watch list (no token input);
  each Bot has its own connector toggle in Bot settings (ADR-059 D14).
- **Owner changes.** `watchRows(botId?)` and `liveWatches(botId)` read the
  rows. `setWatchState(watchId, state, ...by)` pauses, resumes or removes a
  watch without a Turn; the Host then makes the Worker admin write. Removing a watch closes its thread with the
  ADR-057 D7 disposition; `closeThread` refuses a watch thread with
  `watch_open` until its watch is removed.
- **Hits.** `recordWatchHits(bindingId, hits)` is the only entry for inbox
  hits; the Host calls it with each page and acknowledges the page only after
  it resolves. K8 keeps a cursor per binding and generation, so a resent hit
  and a hit of an older generation change nothing; a newer generation starts
  its own cursor. A hit of a removed, superseded (older version) or unknown
  watch, or of an inactive Bot, is audited and dropped. Each watch has at most
  one open hit Turn (`source: 'watch'`, Bot authority, autonomous priority) in
  its thread: hits join it while it has not been submitted and holds hits of
  the same version, and otherwise wait for the next one. A waiting hit is
  checked again before it joins a Turn; once its watch is paused, removed or
  at another version, or its Bot is inactive, it is audited and dropped. A hit row is dropped when its Turn concludes. The Turn's
  request is rendered by the Host from the confirmed config, the catalog and
  the numbers only, with each value's data time and check time in the source
  zone. A hit Turn offers `reply`, `ask_user`, `open_thread` (spawning a
  read-only analysis thread inheriting `authority: 'bot'` and the hit Turn's
  root, counted against the root thread-open budget and Bot active-thread cap)
  and `status_note`; it omits `continue_thread`, `confirmable_action`, routine actions
  and `forward_to_thread`. Any external write action in the spawned thread is
  still gated by the per-tool `ask` confirmation card (ADR-058 D1, ADR-059 D7).
- **ContextPack.** A Bot Turn gets a `watches` section:
  the connection, the catalog sources (label, unit, tz, channel, params and
  secret states) and the Bot's watches with their config (pull watches include
  `every` and `window`; push watches omit both) and,
  when the status reports the same version, their run status. The system
  prompt adds the watch guidance for the connection; a hit Turn gets none.
- **Status.** An idle watch thread's reason is
  `{ kind: 'watch', state, health?, lastCheckedAt?, nextCheckAt? }` from the
  row and the Host's status.
- **Topology H.** The owner switch export refuses a ledger with a live watch,
  a pending hit or a pending dry run with `watch_topology_unsupported`.

### K4 Host reply transaction

The Host execution core exposes `consumeMessage` for the server's
Agent message consumer. Admission checks the exact frozen tenant/device/Agent/
context binding, then commits a synchronous Host `applyMessage` hook and a single
execution-owned message-id/content-hash receipt with its projections. Exceptions
and asynchronous hooks roll back. Accepted replay does not invoke the hook or
recreate projections, including after generation advance; a first delivery for
an old generation is refused. Explicit acknowledged-history compaction removes
these receipts with executions; a retired task is then unknown. K8 uses this
common admission while preserving its business reply arbitration and channel
outbox. See [Host reply ingestion](host-execution-core.md#required-reply-ingestion)
for legacy receipt validation and the external delivery idempotency boundary.

### Embedded wake queue

Only `@byok-sdk/server` provides `wake: { consume(wake, signal) }` and
`server.wakes.schedule/cancel/pending` (routine K2, ADR-038 decisions 5/6).
Hosted cloud ports have no routine timer. Host-owned cron/periodic rules choose
the next epoch-millisecond `availableAt`; SDK wakes are one-shot. Memory queues
are process-local and lose all wakes at exit; routines requiring restart
recovery must use SQLite. Wake rows share its EXCLUSIVE owner and coordinator.

`schedule({ dedupKey, availableAt, payload? })` returns `{ wakeId, accepted }`.
The key contains 1–256 Unicode characters, `availableAt` is a nonnegative safe
integer no more than 368 days in the future, and payload is an opaque string of
at most 4 KiB UTF-8. Past times are immediately due. Invalid input throws
`WakeInputError` with a closed code. An exact key/time/payload replay returns the
original ID and `accepted: false`, including completed keys retained for seven
days. Changed content throws `WakeConflictError`. No hook means schedule throws
`WakeHookMissingError` without writing; reopening SQLite with queued wakes and
no hook also fails inside the open transaction and releases ownership.

One unref'd timer waits at most 60 seconds, then compares wall clock, so a
forward clock jump or simulated sleep does not strand the earliest wake. An
empty queue has no timer. Due wakes are delivered serially in `(next due time,
wakeId)` order. The committed delivery count increments before calling the
hook outside every storage/serialization tail; a hook can await schedule/cancel.
`DueWake` preserves original availableAt and carries deliveredAt, delivery,
wakeId, dedupKey and payload. pending returns queued/delivering records ordered
by `(availableAt, wakeId)`, with delivery count and optional retryAt/lastError.

A resolved hook marks done. Rejection records at most 1 KiB of UTF-8 error text,
keeps availableAt unchanged, and retries after 60 seconds without an attempt
limit. A delivery has a 60-second deadline: invalidate its token **before**
aborting its signal, record the deadline rejection and continue the due batch.
Later settlement of that token cannot change state. An uncooperative hook can
overlap the same wake's redelivery; at-least-once and overlapping delivery require
Host durable occurrence dedup. The Host hook records its decision, schedules the
next wake and submits execution, then resolves; it must not wait for execution
to finish. No late wake expires or is silently discarded; Host decides whether
to skip work and resolves after recording that decision.

cancel deletes only queued wakes. An in-flight wake returns false and is not
interrupted; if that delivery rejects or times out, it still retries. Host must
cancel again once queued, or record abandonment in the hook and resolve.
`close()` synchronously rejects new wake calls with `WakeClosedError`, clears
the timer and invalidates then aborts the current token. It drains accepted
storage operations, never waits for the hook, then closes the composition.
An unfinished row remains queued with its committed delivery number; restart
redelivers with the next number, including after SIGKILL. delivering is an
in-memory projection, not a second persisted state.

The internal WakeStore collector removes only done rows strictly older than
seven days, up to its positive limit per call. Server invokes it at startup,
on schedule and after each delivery, bounded to 100 rows per call. No periodic
idle collector or independent retention policy is added; #412 maintenance can
call the same port. Real OS-sleep timing is not measured by the fake-clock test.

Hosts can pre-persist one execution identity and pass caller taskId with an
explicit device to ordinary/fresh-Agent dispatch. Concurrent same-id calls are
excluded within one facade. The kernel readTaskOffer and facade tasks.offer
validate immutable executable offer receipt and delivered marker; tasks.get
already includes canonical terminal results, tasks.cancel invokes kernel cancel.
A duplicate dispatch remains a conflict and requires exact host-binding readback;
missing authority is not success. No transport seq, recovered promise, consumer
ACK or management HTTP endpoint is invented. Hosts separately persist cancellation
intent and bind host-only message context. A false delivered marker does not
prove mailbox append never happened. End-to-end consumer/provider recovery and
Postgres generic receipt retention remain separate boundaries.

This new persistence/API authority belongs to the 0.17.0 MINOR candidate and is
not part of the published 0.16.0 contract. A version bump is not publication.

## Tenant readiness observation

The SDK exposes a tenant-scoped observed read model over two authorities:
durable paired-device rows (active versus revoked) and the latest unexpired
presence hint for each device. It reports active paired count, revoked count,
live observed presence count, and deterministic counts for every presence
level. `now >= expiresAt` means absence. A revoked device never contributes to
observed presence, even when its lossy row remains in storage. A tenant with
no devices or no live hints returns zeroes, and tenant queries cannot see rows
owned by another tenant. The same aggregate includes each tenant-scoped
device's durable product/name/revocation state and, for active devices only,
the optional unexpired presence facts (release, protocol versions, runtime and
auth observations). Hosts therefore consume one projection rather than
joining device and presence lists.

The reference server uses this same presence store as its sole observation
rule. Its TTL is `longPollHoldMs + 15_000` by default (65 seconds), and must
outlast one held poll. Authenticated hello, accepted envelopes, poll starts
and heartbeat publications renew the same lease. A transport renewal publishes
with `minimumIntervalMs: 0`, which disables throttling in every presence store.
The lease is then `now + TTL` on the store clock, also when that clock moved
backwards, so a wall-clock rollback cannot fail an accepted envelope or a poll.
`machines.list()` projects
`connected` and live discovery facts plus durable identity, harness discovery, and
the latest durable `capabilities` accepted from `conn.hello` (known `CapabilityFlag`
values, omitted before the first handshake, #2471). All dispatches
require an explicit `deviceId`; registered offline targets receive queued work,
while unknown/revoked legacy targets fail with `device_not_found`. Presence
and advertised toolset inventories never gate dispatch; durable capabilities
and the daemon's local acceptance remain the authorities.

This is an SDK-owned observation projection, not a readiness claim or an
execution, authorization, capability, scheduler, load, or admission gate.
Hosts consume the aggregate; they must not re-join `listDevices()` and
`listPresence()` or invent expiry/revocation semantics. Release identity comes
only from U4a `localAgentRelease`; runtime version/auth fields are emitted only
when a real local probe supplied them, and missing facts stay omitted.

## Local daemon lifecycle

`daemon.start()` resolves once local startup is done; it never waits for the
network. Whether the server accepted this device is reported through one
lifecycle model, `status().lifecycle` and the `{kind:'lifecycle'}` event:
`stopped`, `awaiting-enrollment`, `running` with `connection` `connecting` or
`open`, or `halted` with a reason from one closed set (`DaemonHaltReason`:
`unpaired`, `re_pair_required`, `store_not_bound`, `store_owned`,
`device_revoked`, `handshake_rejected`, `replay_cursor_too_old`, `cursor_unreadable`,
`config_invalid`). `open` means
the server accepted this session's `conn.hello` (protocol §8.1). Network
failures never fail `start()` or end the run: the daemon's one reconnect loop
retries with deterministic fleet jitter. A condition a restart cannot fix ends
the run as `halted`, whenever it is found; `start()` throws `DaemonHaltError`
for one it finds locally. `store_owned` and `config_invalid` are found before
the process owns the store and are thrown only, never reported through
`lifecycle`. Every other start failure is a crash: it is thrown as is and
recorded as a `lifecycle` operational-health failure. An unexpected error
after `start()` resolved (an observer callback or the reconnect loop throwing)
is a crash too: the connection stops, the same health failure is recorded,
and `lifecycle` becomes `crashed` (it stays so, also after `stop()`, until the
next `start()`); it is never an unhandled rejection.

`Daemon.whenOpen({ signal })` stays strictly nonblocking with respect to deferred
local probes (#2200). An embedded Host that needs deterministic capability-gated
admission on the first Turn after startup (such as `agentMemoryCommit: 'on-success-if-advertised'`
on macOS where strict-barrier helper proof runs asynchronously after `open`) awaits
`Daemon.whenCapabilitiesSettled({ signal })` (#2471). It binds to the open
`connectionGeneration` (monotonic across reconnects and `stop()`/`start()`) and
resolves `{ status: 'settled', connectionGeneration, capabilities, memoryBackend, deploymentDiscovery }`
only when all four hold for that generation: the connection is still `running/open`
at that generation, the local memory backend proof is no longer `verifying`
(`not-configured`, `unsupported`, `refused`, `unproven`, or `proven`), that
generation's deployment capability discovery (`GET /byok/capabilities`) finished
(`read`, `failed`, or `timeout`), and the server HTTP-200 acknowledged a `conn.hello`
for that generation at or after the resulting capability revision. A mid-proof
disconnect resolves `{ status: 'disconnected', connectionGeneration }` immediately
without carrying stale acknowledgments into the next generation; caller abort,
`halted`, `crashed`, and `stopped` reject with the same errors as `whenOpen()`.
A resolved `whenCapabilitiesSettled()` is not by itself proof that rollback
protection is on. The Host treats it as on only when `status` is `settled` and
`capabilities` includes `agent-memory-commit-on-success`. On `disconnected`, or
on `settled` without the flag (`memoryBackend` `unproven`, `unsupported`,
`refused` or `not-configured`), it either waits, bounded, for the next open and
calls again, or declines the offer or takes an unprotected path on purpose.

A halted or crashed run stops working at once; the Host does not have to call
`stop()` for that. It takes no further `task.offer`, ends every active task
(an interrupt bounded at 5 s, then close) and records
each one's retryable `task.fail` in the journal, which the next `start()`
reports. The ended connection queues nothing more, so its outbox cannot grow.
An embedded Host and `byok-agent` behave the same; the Host still calls
`stop()` to release the store, and `stop()` waits for that teardown (bounded by
`shutdownGraceMs`) before it does. A revoked or superseded device's tasks are
also ended on the server side (`cancelled`, `terminalCause` `device_revoked`
or `device_superseded`), so the journaled fail of such a task is refused there.

`byok-agent start` maps the run's end to its exit code: 0 for a normal stop,
78 for a halt, 1 for a crash (a `crashed` lifecycle included). Under `--service` a halt exits 0, the one status
launchd, systemd and WinSW all leave stopped; a crash still exits 1 and is
restarted by the OS supervisor, which is the only crash retry. The last `lifecycle` event is kept in `audit.jsonl` (also across
rotation); offline `status`, `service-status` and the `doctor` `lifecycle`
check read it, and a halted or crashed daemon fails that check with its
remedy.

The control `status` result carries `clockSkew` (#1114): the device clock
against the HTTP `Date` header of the daemon's last successful pair or token
renewal, as `deviceAheadMs` (positive means the device is ahead),
`uncertaintyMs` and `observedAt`. It is absent when the daemon has no reading
(no pair or renewal since start, a response without a parseable `Date`, or a
device clock set back during the request) and
from an older control peer. The `doctor` `clock-skew` check reads it, passes
within 60 seconds (the default device-proof window; a Host may widen it up to
5 minutes) and warns beyond that. An offline `doctor` reports it as unknown:
it keeps no state file and sends no request. The reading never sets a token
lifetime.

### Service units (#1097)

`EXIT_CODE_CONTRACT` (`lifecycle/exit-codes.ts`) lists every exit status the
client executables use and what a service manager does with it: only 0 stops a
service; any other status, a signal included, restarts it. Every generated unit
encodes that one rule: launchd `KeepAlive.SuccessfulExit = false`, systemd
`Restart=always` with `RestartPreventExitStatus=0`, and WinSW
`<onfailure action="restart">`, which fires on a non-zero exit only. A test
scans `src/bin` and fails on an exit status the contract does not list.

`createServiceLifecycle` is the one service implementation; `byok-agent
install` builds its definition with the same `agentServiceDefinition` an
embedded Host calls. A unit names only a stable launcher: on macOS and Linux
`<storeDir>/service/<name>.launcher.sh`, which execs the program; on Windows the
SCM registration names the installed `<name>.exe`, and the WinSW descriptor it
reads at each start names the program. No unit holds a versioned path or an
environment variable; `start --service` captures the login-shell environment
(#392). Every generated unit carries the SDK marker comment. `inspect()`
classifies the installed unit as `absent`, `exact`, `repairable` (marked, but
it or its launcher differs) or `foreign` (no marker). On Windows the installed
`<name>.exe` is part of the unit: missing, or not the `winswBin` bytes, it is
repairable. Repair runs that exe only while the SCM reports the service
RUNNING; otherwise the SCM must report it STOPPED or not installed, and a
pending, paused or unreadable state fails before anything is written.
`install()` and `repair()` rewrite a repairable unit whole. Nothing changes a foreign unit:
`install`, `repair`, `uninstall`, `start` and `stop` throw `ServiceUnitError`
`service_unit_unmarked`, and only `install({ replaceUnmarked: true })` (CLI
`--replace-unmarked`) replaces it. No marker-less unit is adopted by content.

One lifecycle owner per store sets autostart: `<storeDir>/service/lifecycle-owner.json`
names it (`cli`, `app`, ...). `install` claims it, `uninstall` releases it, and
another owner's `install`, `repair` or `uninstall` throws
`lifecycle_owner_conflict`. A Host that sets autostart with its own mechanism
claims it with `claimServiceLifecycleOwner`. Every change of the record — a
claim, a same-owner service rename, a release, and `install`, `repair` and
`uninstall` for their whole run — holds the cross-process `service-lifecycle`
mutation gate, so it acts on the record it read and never on a successor's.
The gate has no target path: one per user on macOS and Linux, like the service
manager's own per-user namespace, and one per machine on Windows, where the
named pipe has no user. It is never the `store` gate, because a managed install
holds it while the daemon it starts takes `store`. Local-state relocation takes
it once, before its `store` gates, so the order is always `service-lifecycle`
then `store`. A held gate fails at once with `lifecycle_owner_busy`, without
retry; the gate frees itself when its holder process exits.

`inspectStoreServiceState(storeDir)` reads the lifecycle owner for an absolute
store directory and queries that recorded service. It reports `running` if
the manager or the store lock shows a live process. It reports `stopped` only
when the manager confirms a stop or absence in the recorded registration and
the lock is clear. Legacy records without enough manager identity yield
`unknown` when there is no live evidence. This observation holds no reservation
against a later start. A Host performing recovery must hold exclusive store
ownership for its writes.

Under `--service` everything the daemon writes to stdout and stderr goes to its
own log, `<logDir>/daemon.log`, rotated by size while it runs at
`DAEMON_LOG_LIMITS` (10 MiB, 5 files). The service manager's
`service-stdout.log`/`service-stderr.log` receive only output from before that
log opens and a fatal error Node prints itself; each service start rotates one over 1 MiB to a single `.1` copy, and
WinSW rolls its redirect by the same limit (`SERVICE_REDIRECT_LIMITS`).
`ServiceLifecycle.status()` and `inspectServiceLogs` report the log directory
and every log file's size; the diagnostics snapshot and support bundle carry
the sizes only.

## Runtime operation authority

### Runtime environment (#1095)

`RuntimeAdapter.runtimeEnvironment()` is the one source of the environment every
child process of a runtime's tasks receives: the runtime CLI, its version and
login probes, and the MCP servers the daemon probes for it. It returns
`{ env, report }` from one build: `report` lists every name of `env` with its
source (`login-shell`, `windows-session`, `allowlist`, `pass`, or `sdk` for the
`NO_PROXY`/`no_proxy` the builder writes) and every name a base or `pass`
admitted that the hard deny or the conflict rule then removed. It carries no
value. Each SDK adapter
builds it under its `runtimeEnvironment` constructor option; `createDaemon`
gives each adapter it builds `DaemonConfig.runtimes.<id>.runtimeEnvironment`,
else `DaemonConfig.runtimeEnvironment` (#1759). A per-runtime policy replaces
the top-level one for that runtime; the two are never merged.
`createDaemonWithAdapters` rejects both fields.

- `login-shell` (default): the user's login-shell snapshot, captured once per
  process from a closed seed and a fixed `PATH`, never from the daemon's
  `process.env`. A failed capture fails closed: `runtimeEnvironment()` rejects
  with `RuntimeEnvironmentUnavailableError`, detection reports `refused` with
  `runtime_environment_unavailable` and the capture `code`, and an offer is
  declined before claim. win32 has no login shell; its base is the platform
  baseline names (`windows-session`): `PATH` and `PATHEXT` as logon builds
  them from the machine and user `Environment` registry keys (read once per
  process; a failed read is `logon-registry-unavailable`), the other names
  from the live session.
- `allowlist`: the platform baseline plus `allow`, from the live environment.
- `pass`: names read from the live `process.env` at every build.

`@byok-sdk/client/testing` exposes `setLoginShellSnapshotSource` and
`setWindowsLogonRegistrySource` for in-process tests. A child process under
test needs its own source setup.

`CLAUDECODE` and `BYOK_*` are always removed, and `NO_PROXY`/`no_proxy` always
include `127.0.0.1` and `localhost`. An adapter's conflict rule removes base
names when `pass` supplies its trigger (Claude: a passed provider drops the
shell's `ANTHROPIC_*`, Bedrock/Vertex switches and OAuth token).

The running daemon is the only authority for the names. The authenticated
control method `runtimes.environment` builds every adapter's environment on
demand and answers with each report (`built`), the capture's failure code
(`unavailable`) or `failed`, never a value. If a denied control variable —
including `BYOK_TOOL_AUTHORIZATION_GATE` — reaches a build, only its name can
appear, under the `deny` rule; its token, file path or any other value never
does. `byok-agent doctor` prints the names and sources in text and as the
top-level `runtimeEnvironment` of its JSON. It does not rebuild them itself:
its own process has another live environment and cannot see a Host's own
adapters. Offline, or when the daemon does not answer with the exact shape, it
reports `unknown`. Names an adapter adds to one task's environment when it
starts that task are not listed. The diagnostics snapshot and the support
bundle keep only counts per hashed runtime id, and `audit.jsonl` keeps no
names. `byok-agent config check` starts no login shell, so it prints the
file's `runtimeEnvironment` policy, each runtime's effective policy and no names; the same file's static
`toolAuthorization` and bundled `runtimes` isolation
are validated and reported as effective values, so a CLI task selects its
runtime and `auto`/`all` mode from that file without embedded adapters.

### dsh runtime (#1258)

The dsh adapter builds the process environment from `runtimeEnvironment()`
and then owns dsh's bootstrap names: it drops every inherited `DSH_*` and sets
`DSH_HOME` to the Host's `home`, `DSH_AGENTS_HOME` to an empty directory in
it, `DSH_PERMISSION_MODE` to the `sandbox` option and
`DSH_TELEMETRY_MODE=DISABLED`. dsh reads its key in this order: stored
`$DSH_HOME/.credentials.yaml`, the launch environment, `.env` in the invoking
directory, `$DSH_HOME/.env`. The process starts in the execution scratch
directory, so a workspace `.env` never applies. A Host must not leave stored
credentials or a `.env` in the dsh root, or dsh uses them before the key in
the environment. The embedded Host's `resolveKey` callback runs for each
authenticated spawn, including resume and an uncached catalog read. The SDK
sets `BYOK_DSH_PROVIDER_API_KEY` in that child only and records only the
variable name in the patch. A missing or invalid key fails before spawn as a
non-retryable `auth` failure. Installation detection leaves `authPresent`
unset.

Sessions persist under `<home>/sessions/<encoded cwd>/<session id>/`; resume
needs them, and the SDK removes none. The DeepSeek route sends `GET
https://api.deepseek.com/models` at boot when a key is present. A dsh `usage`
event carries the turn's billed tokens and the provider's context usage, both
read from OAR's session totals. See [dsh adapter capabilities](adapter-capabilities.md#dsh-adapter-custom-harness).

An Attempt is one prompt on one process. dsh's subagents and background jobs
outlive the turn, and when one finishes dsh opens a root turn with no prompt. So
on the root turn end the session projects nothing more, closes dsh and disposes
its process tree before it decides the terminal and before the home lease is
released. Background subagents and jobs stop there and their unfinished work is
lost; this is not a failure. `followUp` is refused. A later turn resumes the
session in a new process, and dsh restarts neither.

dsh starts each shell tool in its own process group. `close()` on a live dsh
root reaps them. After a dsh root is killed from outside (SIGKILL, OOM),
disposal ends the tool processes the owned process tree observed while the
root ran ([#1269](https://github.com/aimpact-inc/byok-sdk/issues/1269)).

### agy runtime (#1469)

The agy adapter runs `agy acp --dangerously-skip-permissions
--process-per-session --disable-telemetry` on the user's own Google sign-in by
default (`device-default` and `subscription`): it keeps the user's login-shell
`HOME`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `XDG_*` and
`DBUS_SESSION_BUS_ADDRESS` intact, strips ambient provider credentials and
`GEMINI_*`/`GOOGLE_*`/`AGY_*`/`ANTIGRAVITY_*` overrides (including
`GEMINI_HOME`, so no `--gemini-dir` is passed), and sets
`AGY_CLI_DISABLE_AUTO_UPDATE=true`. agy is in the default runtime set (#2738)
and participates in default auto-selection ahead of Pi (`claude`, `codex`,
`agy`, `pi`). Installation detection (`detect()`) checks native login via the public OAR
`authStatus` reader (`agy models`) and reports `authPresent` without
calling any BYOK `resolveKey`, while task admission (`checkAuth: false`) skips
the auth check and omits `authPresent`. `agy models` is a remote call that also
sends agy's own telemetry to `play.googleapis.com` (only `agy acp` takes
`--disable-telemetry`, agy 1.5.25), so a confirmed sign-in is reused for ten
minutes per installation and the daemon's 60-second scan does not call Google
each time; a signed-out or unknown answer is never kept, and a timed-out check
leaves `authPresent` unset instead of marking agy unavailable. Native-lane conversations live in the
user's `~/.gemini/antigravity-cli` under `runtime-session-external` and are
never branded or swept by the SDK. Display-only message drafts (`messageDraft:
true`) stream from ACP `agent_message_chunk` updates.

Configuring `DaemonConfig.runtimes.agy.home` and `resolveKey` together adds the
optional Gemini-key (`byok`) lane in an OS home the SDK owns: `HOME`,
`USERPROFILE`, `APPDATA`, `LOCALAPPDATA` and `GEMINI_HOME` point into `home`
(passing `--gemini-dir <home>/.gemini`), `XDG_*` is dropped, and
`DBUS_SESSION_BUS_ADDRESS` names a non-existent socket in that home. agy passes
its whole environment to `run_command` and stdio MCP children, so on the keyed
lane no real key may enter it: the embedded Host's `resolveKey` callback
supplies the key fresh for each keyed spawn, including resume, an uncached
catalog read and each command in a quota read, while the real key stays in the
SDK process behind the per-process loopback proxy. An invalid key or resolver
failure stops the keyed attempt before authentication with a non-retryable
`auth` failure. Only the SDK-owned BYOK store is branded and swept by
`agy-session-store`.

Each agy process gets one proxy, started before agy on an ephemeral `127.0.0.1`
port and closed when agy exits. If it cannot start, the task fails before agy
starts, and the failure is retryable. agy gets the proxy address in
`GOOGLE_GEMINI_BASE_URL` and a random per-session token in `GEMINI_API_KEY`. No
public option names that address. The proxy refuses a request without the token
in `x-goog-api-key` or `?key=`, strips both forms, injects the real key and
forwards to `https://generativelanguage.googleapis.com`, which no request can
change. It allows every path, streams without buffering, returns the upstream
status and error body unchanged, and logs no body. During a session, commands and
MCP servers agy starts can spend the user's quota through the proxy, but they
cannot take the key. The upstream connection honors `HTTP_PROXY`, `HTTPS_PROXY`
and `NO_PROXY` from the runtime environment only, and no proxy URL appears in an
error.

An Attempt is one prompt on one process. agy's subagents and schedules run in
the background and report no ACP frame, so on `end_turn` the session closes agy
and disposes its process tree before it decides the terminal and before the
home lease is released. `followUp` is refused. A later turn resumes the session
in a new process and needs no wait after the kill. What a subagent did before
the kill reaches no reminder and no audit.

agy still sends `session/request_permission` for a file outside its workspace,
and a `cancelled` answer ends the turn as a success, so the adapter answers with
an explicit option. A writer gets `allow_once`. A `memory-reader` gets
`allow_once` for reads, `reject_once` for a write below the Agent home outside
its run directory, and `allow_once` otherwise. agy ends the turn after
`reject_once` without asking the model again, so an Attempt ending that way
fails as non-retryable `semantic`. `run_command` is not asked: a reader's shell
write to its home is reported by `agentHomeMemoryChange`.

### Shared ACP dialect and Cursor runtime

Shared `AcpDialect` helpers in `packages/client/src/adapters/acp-dialect.ts`
(`AcpProjection`, `AcpBaseSession`, `toAcpTurnOutcome`, `verifyAdapterDetection`,
and `startSessionWithCleanup`) unify ACP and OAR event projection, verified
admission reuse, owned process-tree disposal, interrupt settlement, and
startup and scratch cleanup across `agy`, `opencode`, `cursor`, `grok`, and `dsh`.

`CursorAdapter` is an opt-in harness (`cursor-agent --force acp`, `platforms: ['darwin', 'linux', 'win32']`)
built on `AcpBaseSession` and `AcpTurnBuffer`. It isolates `CURSOR_CONFIG_DIR`
and `CURSOR_DATA_DIR` inside `0o700` execution scratch directories (enforcing
Cursor's 83-character POSIX `CURSOR_DATA_DIR` limit), uses the CLI's existing
login without sending ACP `authenticate`, and remains `unqualified (fake-CLI)`
until live authenticated execution is qualified. Windows support uses the shared
launcher resolver and kill-on-close Job Object and awaits logged-in live
qualification. `cursor-acp-profile.ts`
implements three Cursor dialect contracts:

- `CURSOR_SESSIONLESS_REPLIES` intercepts all five ID-bearing sessionless
  reverse RPC requests. `cursor/create_plan` returns
  `{ outcome: { outcome: 'rejected' } }` to avoid Cursor's fallback write
  under `~/.cursor/plans`. `cursor/ask_question` returns
  `{ outcome: { outcome: 'skipped' } }` to skip the question directly.
  `cursor/update_todos`, `cursor/task`, and `cursor/generate_image` return `{}`.
  `CursorSession` still fails the turn closed if `end_turn` follows
  `cursor/create_plan`, `cursor/ask_question`, or `session/request_permission`.
- When a `session/request_permission` fallback offers option
  `CURSOR_ASK_QUESTION_SKIP_OPTION_ID` (`__ask_question_skip__`),
  `cursorSession` replies with `{ outcome: { outcome: 'selected', optionId: '__ask_question_skip__' } }`.
  Every other permission request receives `{ outcome: { outcome: 'cancelled' } }`.
- Model configuration normalizes `'auto'` to `'default'` and effort `'xhigh'`
  to `'extra-high'` before verifying native readback.

See [Cursor implementation and qualification](adapter-capabilities.md#cursor-implementation-and-qualification-2514).

### Local runtime probe observation

`RuntimeDetectResult` has one required `kind`: `available`, `not-found`,
`not-executable`, `timeout`, `probe-failed`, or `refused`. Only `available` may carry the
existing optional `version` and `authPresent` facts, plus an optional
`versionVerdict: { state: 'allow', minimumVersion } | { state: 'block', minimumVersion, matched }`
from the effective version policy. Custom adapters must author
this shape; old `present` shapes, mixed authorities, unknown kinds, removed `warn` verdicts, and malformed
metadata are rejected. There is no compatibility translation.

`refused` requires `kind` and `reason`. Its reasons are
`app_server_unavailable` (Codex has no `app-server`), `acp_unavailable`
(an ACP runtime such as Grok has no stdio ACP mode), `platform_unsupported`
(the host `process.platform` is not in the descriptor's `platforms`),
`agent_user_context_unavailable` (the adapter has `agentUserContext:
'excluded'`, but this account cannot create the symbolic links its SDK-owned
home needs), and `version_unsupported` (the installed runtime is below its
minimum version, carrying optional `unsupportedVersion: { installedVersion?, requiredVersion }`). The one
exception is `runtime_environment_unavailable`, which carries exactly one more
field, `code`: the login-shell capture failure code (see Runtime environment
below). No other arm accepts `reason`; arbitrary error text
is never parsed into a reason. Daemon registration, task selection and explicit local
`runtimes`/offline doctor call `observeRuntimeDetection`, which refuses an
unsupported platform before it calls `detect(signal?)` on the actual adapter.
A descriptor without `platforms` has no platform restriction (#635). Detection never
chooses the task lane; `resources.kind` retains that authority. The SDK does
not measure the installed runtime.

Bundled version probes map OS `ENOENT` to `not-found` and
`EACCES`/`EPERM`/`ENOEXEC` to `not-executable`. Platform errno differences remain
visible as observed; file-name heuristics do not invent a more specific cause.
Their own deadline is the authority for `timeout`; a killed process alone is
not evidence of timeout. The probe terminates its version child with SIGKILL
and closes its read pipes at that deadline, resolving at execFile completion.
Other resolver/process failures are `probe-failed`. Failure results contain no
paths, raw error messages, stdout or stderr. Existing authentication observation
semantics and credential custody remain unchanged.

Runtime version policy is one pure data object on an adapter descriptor
(`versionPolicy`: a semver `minimumVersion` and an optional Host-only `block`
list of `exact`/`prefix` specs; [ADR-060](adr/ADR-0060-runtime-minimum-versions.md)).
A descriptor default, an adapter constructor option and
`DaemonConfig.runtimes.<id>.versionPolicy` are complete objects that replace one
another wholesale through one resolver; fields are never merged. Any readable
version `>= minimumVersion` is allowed (`state: 'allow'`) without a notice unless
matched by Host `block`. A token `compareRuntimeSemver` cannot order yields
`state: 'block'` with `matched: 'unreadable'`; a token below `minimumVersion`
yields `state: 'block'` with `matched: '<' + minimumVersion` in verdict
evaluation and is refused during built-in detection as `refused` /
`version_unsupported` with `unsupportedVersion: { installedVersion,
requiredVersion: minimumVersion }`. Only a Host layer may configure `block`; a
descriptor default that carries one is rejected as `invalid_version_policy`
(`block_requires_host`). Both a Host `block` and a `version_unsupported` refusal
are enforced locally before claim and produce `task.decline.code:
runtime_unavailable`, `runtimeUnavailable.cause: version_blocked` and
`retryable: false`.

The native compatibility floors (AGY 1.5.0, DSH 0.2.1-rc.5, OpenCode
1.18.35 on v1 / 2.0.26 on v2) apply even if a Host lowers
`versionPolicy.minimumVersion`; under the default policy, each SDK minimum is at
or above the OAR floor, so the SDK `minimumVersion` is the single floor a Host
sees. Codex also requires 0.48.0 for toolset selection and 0.107.0 for
`nativeInteractions`. Local status and doctor attach `upgrade: { state:
'required', installedVersion?, minimumVersion, command }` only for a
`version_unsupported` refusal; there is no `'available'` upgrade state when the
installed version already meets the minimum.

Hosts can check OAR's suggested minimums for recent model support with
`checkSuggestedRuntimeVersion`. The check accepts and returns SDK runtime IDs,
including `agy` for the OAR manifest's `antigravity` entry. It uses the bundled
`suggestedRuntimeVersions` snapshot by default. A Host can refresh on its own
schedule from
`SUGGESTED_RUNTIME_VERSIONS_URL`, validate the decoded JSON with
`parseSuggestedRuntimeVersions`, and pass the resulting manifest to the check.
The SDK computes this advice offline. The suggestion is informational and
carries no authority over admission or local upgrade state.

The Host can call `upgradeRuntime` explicitly against the SDK install root.
For managed runtimes (Claude, Codex, DSH, OpenCode v2), the operation stages
the npm `latest` release, probes its version and liveness, refuses to publish
unless the probed version is `>= minimumVersion`, and publishes the result
atomically. The daemon checks this managed copy before consulting PATH. AGY and
Grok provide vendor upgrade instructions. Pi is distributed with the SDK.

Minimum versions for Claude Code, Codex, Antigravity, DSH, Grok and OpenCode
are `2.1.336`, `0.175.0`, `1.6.1`, `0.2.2-rc.1`, `1.0.112` and `1.19.5`,
respectively (`MINIMUM_<X>_VERSION`; Pi uses `byok.piRuntimePin`).
`check:version-authority` maps SDK adapter minimums explicitly to entries in
the vendored OAR `.github/runtime-versions.json`. For each mapped entry marked
`accepted` or `minimum`, the SDK minimum version must be at least the OAR
version. Every SDK minimum must have a mapping. OAR runtimes without a BYOK
adapter are outside the check. The BYOK loopback runtime contracts verify SDK
behavior and isolation against the vendored OAR native adapters at the minimum
floor in PR CI and against `latest` nightly.

Pi `authPresent` is pi's own login state, on the installed and `sdkHelperHost`
paths alike. It is `true` when Pi's agent directory (`PI_CODING_AGENT_DIR`,
else `~/.pi/agent`) holds a credential for the global `settings.json`
`defaultProvider`, or for any
provider when `settings.json` is absent or configures no default. A credential
is an `auth.json` login record of pi's `api_key` or `oauth` shape, or a
`models.json` provider entry with a non-empty `apiKey` string. That `apiKey`
counts as written, whether a literal, an env-var reference or a `!command`;
the probe neither resolves the reference nor runs the command. An unreadable or
malformed `auth.json` or `settings.json` observes `false`. A missing
`auth.json` or a missing, unreadable or malformed `models.json` contributes no
credential. The probe inspects only presence and shape; it never returns, logs
or retains a credential value.

Online `status` and `doctor` use the daemon's most recent scan. Offline
`status` shows the last audited observations with a timestamp when available.
Offline `doctor` and support bundles label their explicit probes `local-shell`.
`doctor` carries the same
closed outcome and finite refusal reason in JSON and counts them in text. Its existing
any-present pass/warn rule remains unchanged. Display `present` is a deterministic
projection of `kind === 'available'`, never independent adapter authority.
Custom-adapter throw/malformed results are observed as `probe-failed`; the local
probe wrapper's deadline is observed as `timeout`. This outer deadline does not
claim to cancel arbitrary custom work because `detect()` has no cancellation
contract.

Wire v8 hello and presence carry the same `harnesses` and optional
`runtimeUnavailable` fields. Built-in executors and custom harnesses share the
same ID namespace. An advertised executor can carry a `versionPolicy` verdict.
The typed causes explain unavailable executors, including `version_blocked`
when the Host's policy refuses an installed release. The cloud checks explicit
targets against the last accepted hello before enqueueing.

The daemon scans its executors at startup and periodically while running. It
publishes a fresh hello when the advertised inventory changes. Task admission
checks the inventory acknowledged on the current connection and observes the
selected adapter before preparing a launch.

`DaemonStatus` and control `status` carry `runtimes: RuntimeObservation[]`,
including unavailable outcomes, plus the closed `environment` projection.
An observation carries the optional local `versionVerdict`, `versionChange`,
`unsupportedVersion` and `upgrade` (#1103, #2772) inline in both; audit drops
all of them. A runtime detection result that carries the removed `warn` state
or `advisory` field is invalid. The CLI and the daemon
must be the same release: a reader parses only this inline shape.
`environment-resolved` is emitted once after ownership is acquired and before
runtime detection; audit uses the same content-free flat shape as #409.

Restart version changes are local-only evidence: the daemon compares each
present runtime's normalized token with `<storeDir>/runtime-versions.json`,
warns once on startup stderr, and reports `versionChange` in local
`status`/`doctor`. Upgrades and downgrades both notify; a downgrade uses the
stronger wording because the installed CLI may have been replaced. A first run
records a baseline without notifying; a corrupt or unreadable file warns once
and never blocks startup. Version text and the change never enter
`conn.hello`, presence, `audit.jsonl` or `DaemonRecord`, and offline
`doctor` reports unknown instead of reconstructing a previous version.

The runtime executable is local-only evidence too (#1103 O10). An available
`RuntimeDetectResult` and `RuntimeObservation` may carry `executablePath` (the
absolute file detection ran) and `executableSource`: `config` when the
adapter's Host `resolveBin` option chose it, `env` for a `BYOK_<RUNTIME>_BIN`
override, `managed` for the selected SDK installation, or `path` for a bare
name. Both come from the adapter's one bin
resolution and, for Claude and Codex, `resolveRuntimeInvocation`; no reader
searches PATH to fill them. On win32 that invocation finds Claude's or Codex's
file on PATH, so their `path` source has a path. Otherwise a bare name is
found by the OS at spawn, so `path` carries no path. Pi reports the fields only
for a Host `resolveBin` on its plain pi-rpc lane, the one lane that launches
that file; its bundled package, `BYOK_PI_BIN`, durable lane and SDK helper
host launch SDK entries and report neither field.
`Daemon.status()` and control `status` carry them inline, and `status`,
`runtimes` and `doctor` print them
as `executable=<source>("<path>")`. The path can name the local user, so it
never enters `conn.hello`, presence, `audit.jsonl`, `DaemonRecord` or a
support bundle.

A reader reports unknown when an observation omits these fields. It never
translates `runtimeIds` into availability or executes a local probe to fill
the missing daemon facts.

### Durable daemon records

`byok-agent start` projects observed events once into `DaemonRecord` and
serializes each record once. The returned JSON line feeds both stdout and
`audit.jsonl`; each corresponding line is byte-identical. Records contain
lifecycle facts, IDs, closed codes, configured identifiers, byte sizes, counts
and timestamps. Progress is aggregated per turn, with an unfinished turn flushed
before its terminal record or on shutdown. Artifact names, runtime version text,
approval/completion summaries and free-form reasons never enter these sinks.
Offline observations retain only closed outcomes and refusal reasons with
their timestamp. Full events remain on the authenticated control socket;
`tasks --follow` requires that socket. Support-bundle kinds come from
`DAEMON_RECORD_KINDS`.

Start's durable stderr diagnostics contain closed categories and reason byte
counts, never raw adapter/library errors or stacks. SDK-authored actionable
configuration templates retain their configured path and repair guidance;
parser errors cannot inject config excerpts into those templates. The library
still rejects with the original error object, and the CLI retains crash exit 1,
halt exit 78 (0 under `--service`) and the halt remedy. Under `--service` these
diagnostics go to the daemon log (#1097).

### Explicit local device diagnostics and metadata repair

`diagnoseDevice(config, { adapters?, runtimeProbeTimeoutMs? })` is the public,
read-only projection of the existing local collector. Embedded hosts supply
actual adapters; the result is device observation, not Agent readiness. The
API does not read OS enrollment credentials and does not expose private
collector clock/control injection seams.

`repairDeviceEnrollmentMetadata(config, { confirmed: true, expectedDeviceId,
expectedTenantId })` is an explicit operator action. It requires a matching
existing OS enrollment authority and the same exclusive store lease used by
daemon startup/pairing. Reachable authenticated control refuses; unreachable
control is not quiescence proof. It restores only missing or valid-stale
non-secret `device.json` from the OS authority, then reads back the
metadata. It is the only path that writes the projection outside pairing:
startup never self-heals it (#1094). Invalid/legacy/special-file projections,
missing/unavailable authority and mismatched identity fail closed. It never
renews/replaces credentials, creates a daemon, starts a task, or rebuilds a
journal. Closed error codes and the result omit OS error details and secret
bytes. `repaired` / `not-needed` describe projection readback only, not live
service, credential validity or Agent readiness; a crash can require another
projection rebuild from the OS authority.

CLI: `doctor --repair restore-enrollment-metadata --expected-device-id <id>
--expected-tenant-id <id> --yes [--json] --config <path>` emits `{ repair }` in
JSON mode. Typed action failures emit `{ repair: { action, scope, status: "failed", code } }` and exit nonzero. Both expected identities come from the authorized host enrollment,
not the potentially stale file. Unsupported/missing actions and conflicting
`--fix` are rejected. Existing `doctor --fix --yes` remains health-quarantine
only; ordinary doctor emits `{ diagnostics, logDir, environment, runtimeEnvironment, fix? }`.
See [downstream integration](agent-diagnostics-integration.md).

### Prepared operations

`@byok-sdk/client` 0.4.0 has one breaking custom-adapter contract. A
`RuntimeAdapter` exposes a required frozen `descriptor` and a required,
side-effect-free `prepare()` method; preparation returns either a fail-closed
rejection or one `PreparedRuntimeOperation`. There is no direct adapter
`start()` path and no 0.3 compatibility shape.

For every offer, the daemon snapshots the descriptor, resolves toolset
authority, and calls `prepare()` before it claims the task. Preparation
must not spawn, create a temporary file, mutate or allocate a workspace,
allocate a session id, or read a credential value. It pins the runtime's
provider/model/lane and launcher decision. The daemon then
seals one immutable operation manifest before `task.claim`; its runtime id,
descriptor, toolset ids, dispatch selection, session/workspace identity
and forwarded environment **names** are the only authority reused for claim,
environment projection and prepared-operation start. Credential values never
enter this manifest, diagnostics, or wire messages.

An unsupported instruction, lane/runtime/model combination, missing
BYOK custody launcher, or local toolset/session incompatibility is declined
before claim. A prepared operation receives runtime resources only after the
sealed manifest exists and claim has succeeded. This is a client-internal
admission/lifecycle cut: protocol-v1 bytes and runtime ids are unchanged.

### Prepared launch

A prepared Execution does not carry an instruction. It carries a reference to
an already-prepared preparation record plus the retained artifact that record
retained, and the runtime's job is to send those exact bytes — not to compile a
request of its own. `RuntimeOperationStartInput` is therefore discriminated:
the ordinary variant carries a resolved `instruction`, the prepared variant
carries the preparation, and an adapter that has no prepared lane refuses the
variant by name. Only the pi lane can consume one, because the artifact is
compiled against the verified installed pi closure.

The SDK-owned `byok-pi-prepared` host creates an official `createAgentSession`
with only its inline extension and counted tools, then runs the SDK's bounded
prepared RPC commands. The extension uses public `context_with_system` to inject
Host history. `ModelRuntime.registerProvider({ streamSimple })` wraps the public
OpenAI-completions serializer with a scoped fetch gate. Ordinary Pi RPC does not
implement this SDK prepared command contract.

Preparation accepts exactly `prompt: { systemPrompt: string }`. This is a semantic
cut: the prepared model sees only the Host's complete system prompt, without Pi's
default coding prompt. The Host owns framing and product instructions. Removed
renderer inputs (custom/append prompt, cwd, tool snippets/guidelines, skills,
context files and docs paths) are rejected, never read through a compatibility
branch. Tools are supplied only through the observed tools parameter. Compile
creates no Session and reads no local prompt resources.

A1″ compiles D using the official `streamSimple` at the real baseUrl, so endpoint
compatibility remains upstream-owned. Compile provides a placeholder key, empty
environment, explicit cache/retry options, and a capture fetch that throws. That
fetch must be called exactly once and capture URL/body; zero or multiple calls
fail closed without D. Compile reads no credential or real transport configuration.
The exact-pin conformance is required before any Pi upgrade. The accepted residual
risk is an upstream regression that ignores injected fetch combined with a missed
conformance regression; only the placeholder key could then reach the intended
provider. Refusal/no billing is an Owner assumption, not live-provider evidence.

Envelope v4 retains the original Host request and complete captured body D. P(D)
is D and residual is empty; requestBytes is UTF-8 bytes, not tokens. Runtime and
compiler identity change requires the Host to reissue its ruling with
`ruledResidualKeys=[]` and re-probe C after separately approved M5. The bound
remains requestBytes+C. No prior fork ruling or C transfers automatically.

At admission the runtime verifies envelope digest, independent model/binding and
observed tool executor identities. On the first request its injected fetch compares
URL and serialized body with captured D before any transport. Drift sends nothing
and records a typed refusal in the gate closure, surviving upstream's generic
Connection error. A refusal on request 2 or later emits one SDK-owned
`prepared_run_refused` frame before native error events. Its closed code and
request sequence become a non-retryable run/authority failure; the daemon emits
`task.fail` with that exact code as `reason` (for example,
`prepared_context_drift`). No provider error text is parsed, and a refused
continuation cannot complete successfully. AgentSession retry and provider retry are both disabled. Each
stream has an at-most-once fetch and forbids redirects. Tool-result continuations
are not pre-frozen and never replay the first D: their accepted risk remains
Errata 1 E4.4, covered by post-response overflow detection, an event and an alert.
The existing usage-before-body, typed overflow/usage_unavailable and pre-pin
checks remain mandatory.

The host registers no uncounted native tool, no message tool, and loads no device
extensions, skills, context files or prompt templates. Its resource loader loads
only the owned inline extension. MCP calls use the existing task-scoped pool.
A zero-tool session is supported: it is a record whose counted
manifest is empty (`requiredToolsets: []`, `agentMemory: 'none'`, and no result-document selection) (see the lifecycle below).

One refusal is structural rather than incidental. A prepared Execution never
resumes: a resume `session` and a preparation reference together fail closed,
because resuming binds the frozen request to a history nobody counted.

A prepared session launches no native tool. A preparation observes and counts
MCP tools only. `requiredToolsets: []` is valid on preparation. With
`agentMemory: 'none'` and no result-document selection that record counts zero tools at all, and the record is admitted and launched with zero tools from 0.24.0; earlier
releases refused it at three points (preparation, admission and the Pi launch) even
though the protocol accepted it. The prepared offer for such a record omits
`requiredToolsets`, because an offer's own `requiredToolsets` stays non-empty
(`RequiredToolsetsSchema` is `.min(1)`); an offer that names `[]` is a schema failure,
not a tool-less request. General ordinary-offer toolset
requirements are unchanged, including the ordinary lane's refusal to run a required
toolset that resolves to no server.

The input support set is text-only user history, host-canonical assistant text
history, and the current user message. Host-canonical assistant text is a
different fact from a provider-generated assistant turn. The wire requires
`origin: 'host_canonical'` and accepts text only. A2′ uses a request-local sentinel
(api/provider/model, zero usage, stopReason) solely in capture input and the
`context_with_system` return. Conformance proves it is wire-neutral. It is absent
from retained envelopes, SessionManager entries and RPC context readback; it is
not evidence of a prior provider call. Provider-generated history, tool-result
history and multimodal content remain unsupported input.

A preparation is admitted only if the `prompt_prepared` frame it would be
launched with fits one RPC frame the runtime accepts. The bound is the
SDK's (`RPC_MAX_FRAME_BYTES`, 8 MiB including LF, shared by admission, sender
and prepared RPC reader), so it is decided immediately after the compile and BEFORE the operator's
per-artifact retention policy: an envelope that can never be handed to the
runtime in one frame can never be launched, and counting, retaining or charging
it against a scope aggregate would be work done for an artifact nobody can
consume. The frame is BUILT, not estimated — one builder produces the bytes the
service measures and the bytes the launcher writes, and the command states its
own correlation id so the transport adds nothing the measurement did not see. An
over-cap frame refuses non-retryably as `rpc_frame_too_large`, carrying the
measured length beside the cap; the same input recompiles to the same frame, so
nothing here retries.

### The prepared offer, and the moment a record is consumed

A prepared Execution reaches a device as a `task.offer` with `preparation`. It
requires `egressPolicy`, optionally carries `messageEgress`, carries no
instruction, and its `session` is always `{ mode: 'fresh' }`. On long-poll, both an unknown executable message
type and an unknown key in a strict payload freeze the cursor. Enqueue capability
gates prevent version-skewed delivery; they do not translate older offers.
The missing instruction and the fixed fresh session are structural, not defaults.

Nothing the offer states about the preparation is authority. `reference`,
`requestDigest` and `artifactDigest` are the Host re-presenting what this
device's own receipt told it, and the device compares each against its durable
record.

The lifecycle is prepare → offer_prepared → admit → compare → seal → pin → claim
→ start. Admission is the SAME admission every other offer runs, including the
Pi `tools/list` probe of each projected server. What is added is a comparison at
the seal point, item by item, because a refused prepared Execution has to say
WHAT differed rather than that a digest moved: the device row, the Agent, the
profile revision, the limits-policy revision, the re-presented request and
envelope digests, the installed runtime identity,
the model-visible tool set by name, and finally the two
surface digests — which are recomputed on the LIVE observation with the same
functions the preparation computed the recorded ones with. Every difference
declines non-retryably, with its own reason.

The toolset revisions both digests bind are the revisions of the toolsets the RECORD
names, read from the same registry snapshot the preparation read. A toolset that is
configured on the device but named by no record is not part of that binding, so
configuring or changing an unrelated toolset never invalidates a prepared record.
A tool-less record (an empty counted manifest, no memory) binds no toolset at all.

Prepared execution injects no message MCP helper. Memory uses the explicit
`agentMemory` selection described below; `none` starts no memory helper, so a tool-less
prepared start without a result-document selection launches no MCP server. A result-document selection adds the one SDK `submit_result` tool to both the counted and launched manifest. Message context remains server-only;
`messageEgress` enables the existing durable outbox. The daemon collects Pi text
progress into the final reply. Overflow or missing/unreadable usage fails before
any body can be published. At turn end it checks usage first, extracts any selected
result document, appends and publishes its immutable draft, and waits for the exact
accepted disposition before `task.complete` with `preparedObservation`. Activity
and terminal envelopes go to the Host as is, as for fresh Agent egress offers.
The message tool never enters D.

**Prepared Agent memory (scoped v8 cut).**
[Prepared Agent Memory Contract](researches/2026-09-28-prepared-agent-memory-contract.md)
(superseded in part: [ADR-037](adr/ADR-0037-minimal-guardrails.md) removed its helper attestation, and this
spec admits tool-less records; where they differ, this spec governs)
requires `agentMemory: 'none' | 'read' | 'read-write'` on local/remote preparation,
receipt bindings and prepared offers. A trusted device authority grants a ceiling;
preparation and execution both check it. Memory-only preparation uses
`requiredToolsets: []`, while the prepared offer omits that optional field; a tool-less
preparation (`agentMemory: 'none'`) is the same shape with no memory tools either.

The credential-free SDK descriptor supplies the complete tool schemas and operation
metadata. Selected tools and mode participate in the existing compiler/count/digest
path. The SDK does not attest the memory helpers. After comparison, pin and claim,
the daemon mints a private task token. The execution helper's full descriptor must
match before a model request. `read` exposes recall only;
`read-write` additionally exposes save. Both the helper and daemon reject writes
outside that grant.

Device-local home/CAS and live recall semantics remain authoritative. Counted memory
tool schemas do not freeze memory file contents. This cut adds no automatic snapshot,
Host UI or native tools. SDK source is now v9 (see the v9 cut); downstream paired upgrade and deployment
remain separate actions. No v7 reader, mode default or fallback is retained.

Fresh Pi execution keeps Pi's default native tools, the SDK web and todo
extensions, the pi-subagents extension (see "Pi subagents") and the
user's own extensions and skills. For Agent tasks on the
ordinary RPC lane, local `PiAdapterOptions.agentUserContext: 'excluded'`
removes user extensions, skills, templates, themes and session resource
settings; it isolates context and never removes a tool. `agentUserContext: 'excluded'` excludes user-level resources and the instruction files of every directory above the Agent home. Instruction files in the Agent home (`lease.canonicalHome`) itself and its subdirectories load as usual. Pi
keeps only context files whose real path is in the Agent home, the same rule
as Claude. The
excluded loader uses a fresh SDK resources directory while Pi's original
model/auth stores remain the authentication authority; credentials are not
copied or added to tool environments. Prepared/durable lanes reject `excluded`
before spawning. The digest-bound ordinary launch config v13 carries
`agentUserContext`, `agentHome`, task-scoped `skillPaths`, `agentExtensionPaths`,
`disableNativeWriteTools`, the optional internal file-scope guard (dreaming
`memory` lane or Pi `memory-reader` home guard) and the `auto` gate address.
`agentHome` is the lease's canonical home under `excluded` and null otherwise. An excluded Agent
task requires a sealed canonical-home lease before spawn.
`PiAdapterOptions.agentExtensionPaths` supplies trusted executable paths for
Agent RPC operations, including resume. Host skills are selected per operation
through the [task-scoped skills contract](#task-scoped-skills). The existing
session-storage directory setting remains authoritative for continuity. Prepared execution launches
no native tool. Observed MCP toolsets and reserved helpers on fresh offers
remain separately admitted; prepared offers expose only their counted MCP tools
and explicitly selected SDK memory tools.

Pin strictly precedes claim, and that ordering is the whole single-consumption
guarantee. Two runners can both compare successfully; they then race one
compare-and-set inside the store, and the loser sends no claim and dispatches
nothing. The pin names the exact sealed Execution that took it, and is released
at one moment — the Execution's terminal — because a record whose bytes a live
process may still be sending must not be collected. A pinned record is never
garbage-collected, whatever its retention horizon says.

The prepared start input reaches the adapter only after all four of those steps.
The expectations it carries come from the durable record, never from the
envelope on disk: the native contract is explicit that a value read out of the
envelope can never serve as its own expectation.

The record has to be READ before any of that, and on a restarted daemon that
means opening the store: the offer path is reachable before any control call
has, and a store nobody opened holds an empty map, not an empty device. The
lane awaits the preparation service's own open latch before its first lookup,
and every store read refuses on an unopened store rather than answering
`undefined` — an absent record and an unread one mean opposite things.

The durable record carries its own schema version, separate from the wire
version the control request, receipt and artifact share. A record written at
any other record schema version is refused on replay: no compatibility read and
no migration, because the older shape is missing facts a prepared Execution
cannot be launched without. The refusal lands before the store opens, so it
writes nothing and collects nothing — the log and its artifacts stay exactly as
found, pending explicit operator disposition.

That refusal turns the input-preparation LANE off, not the daemon. A daemon
whose record log holds an older record starts normally and runs every other
task; only the lane refuses, typed, as `input_preparation_record_log_unsupported`
— on every local `input_preparation.*` call (the message names the record log),
on every remote completion, by not advertising the input-preparation capability
(so the cloud refuses to enqueue onto it), and by carrying no prepared-offer
lane (so a prepared `task.offer` that reaches it is declined, naming the
missing flag). Nothing is migrated, read
forward or deleted automatically. **Operator step:** stop the daemon, move
the whole `<storeDir>/input-preparation/` directory aside (it holds only records
this build refuses; keep it if it is needed for audit), and start the daemon
again. The lane comes back empty under the current record schema version.

`ready` answers exactly one question: CAN THIS PREPARATION BE CONSUMED. It is
not Host budget admission. The device performs no budget arithmetic anywhere on
this surface, so a ready receipt states that the evidence holds — never that
the spend fits a window.

**Bounded admission (2026-09-23).** Admission is split between two
authorities. The SDK proves WHICH exact D it prepared and how large it is; the
Host decides whether it fits. The size evidence is the artifact's existing
`requestBytes` — the exact UTF-8 byte length of the frozen D, measured by the
daemon's own compiler — and there is no second byte-bound field, no token
estimate (no `chars/4`, no padding) and no Host-injected bound adapter. The
numeric budget stays entirely Host-side: after reading a ready receipt the Host
checks `requestBytes + C + max_tokens <= window` once, where `C` is the
template constant its accounting ruling binds to the receipt's
`toolManifestDigest`, and records an over-budget preparation as its own
`preparation_context_too_large`. The SDK's `accountingPolicyRef` stays an
applicability check and carries no number.

> **Superseded — the live-tokenizer readiness gate.** Earlier revisions of this
> section required provider counter evidence on every ready record
> (`counter_missing` otherwise), so no record could reach ready without a live
> tokenizer call against the provider. That requirement is withdrawn: most BYOK
> providers expose no tokenizer, and an exact pre-count is not what admission
> depends on. `counter_missing` and the counter result's `kind` (whose `bound`
> member no adapter could honestly state) are removed, the successful terminal
> state `counted` is now `prepared`, and the not-yet-terminal readiness reason
> `not_counted` is now `not_prepared`. The cut is one-shot — wire version 5,
> record schema version 6 — and a record written before it is refused on replay
> as an unsupported record version, never read forward.

**The capability token carries the contract version.** The cloud relay wire —
the `agent.input.preparation` payload and the completion receipt summary —
carries no version field, so a device and a cloud on different contract
versions used to find out only when a completion PUT failed its strict schema,
and the device then redelivered that envelope forever. The device capability
is therefore `agent-input-preparation-v<N>`, where `<N>` is
`INPUT_PREPARATION_WIRE_VERSION` (currently `agent-input-preparation-v9`). A
daemon declares only the token of the version it speaks; the cloud's
input-preparation and prepared-offer enqueue gates accept only the token of the
version they speak, so a skewed device is refused at enqueue with
`agent_capability_missing` and no receipt or mailbox row. The retired
unversioned `agent-input-preparation` (0.19 and earlier) is accepted nowhere;
there is no dual token. The completion route stays unconditional, so a row
already in flight can still be discharged — but only by a device and a cloud on
the SAME contract version. The token gates admission, not rows admitted before
the cut: a row a 0.19 cloud relayed is still in flight after either side
upgrades, and its completion crosses versions in both directions. A new device
answers it with `prepared` (or `input_preparation_record_log_unsupported`),
which a 0.19 cloud's strict schema rejects; a 0.19 device answers a new cloud
with `counted` and a counter `kind`, which the new cloud rejects. Either way the
completion PUT fails with a 422, the device keeps the envelope for redelivery,
and its strictly seq-ordered cursor stalls — which blocks that device's WHOLE
mailbox, not only preparation. There is no v4 parser, dual read or migration
for this, by decision: the lane never reached production readiness on 0.19.

**Operator precondition for the one-shot v8 cut.** Drain preparation requests,
prepared Executions, required message dispositions and old mailbox entries before
upgrading cloud and device together. Recreate preparations using the Host-owned
systemPrompt, official identity and explicit memory selection. The capability is
`agent-input-preparation-v8`; wire and record versions both advance to 8, with no dual token/read. Older records
are refused; the operator moves the old namespace aside with the daemon stopped,
after the drain (see the operator step above). The fourteen admission comparisons retain their roles; the compiler,
envelope and identity values being compared change. A skipped drain needs explicit
operator handling of the old entries; upgrading alone does not repair them.

**Operator precondition for the v9 cut (ADR-037).** Wire version 9 removes
`permissionMode` from the request and the binding, replaces the artifact's
`toolImplementationKinds` with `toolNames`, and removes the readiness reason
`executor_identity_unproven`. The capability is `agent-input-preparation-v9`.
The local record is version 10. The prepared tool binding and surface digests
are version 3 and the Pi MCP fingerprint is version 2, so a record prepared
before this change declines with `preparation_tool_binding_digest_mismatch`.
Apply the same drain, paired upgrade and operator steps as for
the v8 cut, then recreate the preparations.

The evidence has four parts, and each is read off a recorded fact rather than
asserted.

**The native projection contract.** The artifact carries the compiler's own
`projection` (`{version: 3, kind, digest}`) and its classified `residual` list
(`{key, valueClass}` per top-level key of D outside P(D)), copied verbatim off
the envelope. `kind: content_complete` means every context-derived byte of D is
byte-identically inside P(D) and every remaining key was classified; anything
else is `projection_unknown`. The SDK re-derives no part of that — the
classification table belongs to the compiler, and a local copy would be a
shadow parser for the same semantic fact. The one value it does recompute is
`projection.digest`, over the envelope's own counted-projection bytes; a
mismatch refuses the artifact outright (`projection_digest_mismatch`) rather
than storing a digest that describes bytes nobody has. A value class outside
the compiler's closed set, or a prepared-request `compilerVersion` other than
the one this build consumes, is refused the same way
(`unsupported_compiler_version`). The observed compiler version — never a
literal this SDK chose — is what the runtime identity binds.

**The Host's accounting ruling.** No residual `valueClass` states, implies or
denies that a key costs tokens; that is an external accounting fact the
compiler cannot prove. So the ruling is Host-authored and travels on the
request as `accountingPolicyRef {revision, ruledRuntime, ruledTarget,
ruledResidualKeys}`, recorded verbatim on the binding. The SDK checks
APPLICABILITY and nothing else: every residual key must appear in
`ruledResidualKeys` (`residual_not_ruled` otherwise), and the ruling must name
this preparation's own runtime identity and endpoint/model
(`accounting_policy_inapplicable` otherwise). A request that names no ruling
carries `accounting_policy_missing`; there is no default, because "nobody
ruled" and "everything is ruled" are different facts.

**Text-only D.** The first release admits text-only D, because a non-text part
is priced by the provider in a way no byte length of D describes. When the
artifact is retained, the service reads D's own bytes once: every
`messages[]` entry whose `content` is an array must hold only parts whose
`type` is exactly `text`, and anything the rule cannot read counts as not text.
The answer is durable on the record (`requestContentTextOnly`), and a record
that holds an artifact without a true answer carries
`request_content_not_text`.

**The optional count.** A counter adapter is optional in
`DaemonConfig.inputPreparation`. Without one, a preparation compiles, retains
its artifact and settles as `prepared` in one serialized store closure: no
counter call, no `counting` state, and no `maxCounterCallsPerScope`
reservation consumed. With one, the counter is called exactly once per
preparation and is a tightener, never the size evidence. Its evidence carries
`providerEvidence {projectionDigest, endpoint, modelId, asserted {httpStatus,
usageFields, responseDigest}}`. The service compares `projectionDigest` against
the artifact's own projection digest and the endpoint/model against the counted
target; a missing or mismatched one refuses the count as `counter_unavailable`
rather than persisting a number bound to a projection nobody can name.
`endpoint` is the INFERENCE target identity (`selection.model.baseUrl`) the
count is bound to, never the URL of the counting/tokenizer HTTP call the
adapter placed; nothing here proves the counting route and the inference route
are equivalent, and establishing that equivalence is external evidence work.
`method` and `methodVersion` are co-recorded siblings on the counter evidence,
deliberately NOT bound into `providerEvidence` — the digest/target comparison
covers `projectionDigest` and `endpoint`/`modelId` only, and binding the
counting-method identity in would be a wire-shape change requiring an Owner
ruling. What the provider asserted is stored and never second-guessed —
re-deriving a usage number locally is exactly the shadow accounting this
surface exists to avoid. A counter that IS present is still judged: a
`test_fixture` authority keeps `counter_authority_not_production` on the
receipt forever, so an offline suite can never look like production accounting
evidence, and an uncovered count keeps `counter_coverage_incomplete`. An absent
counter produces neither reason.

On a default install, meanwhile, no record can reach READY at all: an SDK
with no Host accounting ruling adds `accounting_policy_missing`. A real prepared offer against such a record
declines `preparation_not_ready` — and will keep doing so until a Host ruling
lands. That is the SDK's shipped default, not a
misconfiguration. A production counter is no longer on that list.

### Post-admission runtime failure authority

After claim, every expected adapter failure crosses one of two boundaries as a
`RuntimeExecutionFailure`: `start` before a `Session` is published, or `run`
from the published Session's event iterator. Its `retry` is explicitly
`retryable` or `non-retryable` and is never derived from reason text. It has
no other classification axis: `retry` is the only retry authority and
`failure` (below) the only failure class (#1758).

OAR start error classification for Grok, agy, Codex, dsh and OpenCode is owned by `packages/client/src/adapters/runtime-start-failure.ts`. An archived resume target is non-retryable; a target in use is retryable.

- Vendor-native terminal task failure is non-retryable unless the provider
  supplies structured retry authority.
- Spawn, transport, or child-process disappearance before native terminal
  evidence is retryable.
- Session identity mismatch, malformed authoritative frames, or sealed
  operation-manifest drift is non-retryable.
- A bare throw, wrong-phase typed failure, or Session iterator that ends
  without `turn_end` or a typed failure is an adapter-contract violation. It
  produces one stable non-retryable failure; TaskRunner does not inspect the
  thrown message to invent semantics.

`AgentEvent.error` remains diagnostic and may precede either success or typed
failure. It is not terminal authority. Success still requires `turn_end`.
TaskRunner projects the typed retry disposition onto the existing
`task.fail.reason` and `task.fail.retryable` fields, so protocol-v1 bytes and
event variants do not change. Interruption/close evidence is a separate
teardown lifecycle and cannot rewrite an already established semantic result.

A `RuntimeExecutionFailure` also carries `failure`, a closed runtime failure
class with an optional quota `resetsAt` (#869) and quota `scope` (#1271). An adapter uses the runtime evidence listed below. Without that evidence
the class is `unknown`. A class the vendored OAR derives from a generic error-text rule is marked, and
the adapter sends it as `unknown`. TaskRunner copies it to `task.fail.failure`
when the server advertises `runtime-failure-class`, and gives a failure it
makes itself `unknown`, except an Agent-memory start refusal (below). It keeps `scope` only when the server also advertises
`runtime-quota-scope`. The class never changes `retry`.

| Runtime | Evidence |
|---|---|
| Claude | the turn's last `assistant.error`; a `rate_limit` with a `rejected` `rate_limit_event` is `quota` with its `resetsAt`, otherwise `rate_limited`; else `result.api_error_status`. A `quota` takes `scope` from `rate_limit_info.rateLimitType`: `five_hour` and `seven_day` are `account`, `seven_day_opus` and `seven_day_sonnet` are `model`, any other value or none gives no `scope` |
| Codex | the vendored OAR turn outcome from `turn.error.codexErrorInfo`. Quota can carry OAR's reset time from a structured provider error or a native account-limit update bound to the failing turn. `unauthorized` and an `other` class OAR takes from Anthropic's generic error wording are sent as `unknown` |
| Grok | the vendored OAR turn outcome, and the start `RuntimeFailureError`; -32003 covers every 429, so a usage limit shows as `rate_limited`; a class OAR derives from the error text (a failed prompt that is not a process exit, -32000 or -32003, and whose last ended `retry_state` is missing or has an `error_type` outside Grok's table) is sent as `unknown` |
| agy | the vendored OAR turn outcome, including the reset time from a native quota notice recognized by OAR. A class OAR took from a generic error-text rule is sent as `unknown` |
| dsh | the native `LlmFailure` code, then its HTTP status, through the vendored OAR dsh table; no class comes from error text |
| Pi | no structured field: `unknown` |

Claude, Codex, Grok, OpenCode, Pi (the rpc, prepared and durable lanes), dsh and agy report a
runtime process that ends on its own before its terminal, during start or a turn,
as `runtime_exited`; an exit the SDK or the vendored session asked for is not one.
Pi's durable lane recovers a worker that ends on its own during a run (within its
respawn limit). When that recovery is refused, the worker ends on its own while
the daemon awaits its reply to a tool or shell acknowledgement, or a respawned
worker ends on its own before its start receipt, the run fails as
`runtime_exited`; a reported worker
failure, a refused or changed start receipt and a protocol violation are `unknown`.
Its start failures are typed and not retryable: a worker that ends on its own
before its start receipt is `runtime_exited`, any other is `unknown`.

### Offer admission timings

The one `task.claim` or `task.decline` that the task runner sends for an
offer carries `admission`; a sealed task's decline carries it in plaintext,
including the sealed-open, gate self-check and `sealed_key_unavailable`
declines, and a decline sent outside the task runner (the inbound journal's
over-bound refusal, restart recovery) carries none. It holds device
monotonic-clock durations in whole milliseconds, from the `task.offer`
dispatch to that message, with a required `totalMs` and a key for each timed
phase that ran (`agentHomeWaitMs`, `messageHelperPreflightMs`,
`resultHelperPreflightMs`, `toolsetProbeMs`, `runtimeLaunchMs`). The daemon
observer's `claimed` and `failed` (`preClaim`) events carry the same object.
It is telemetry for admission calibration, not task state: `TaskAttempt` does
not store it and `TerminalResult` does not project it; a decline's timings are
read from the typed decline envelope.

### Terminal inference usage observation

The three terminal messages may carry one bounded `TerminalInferenceUsage`
observation. It is a device/runtime telemetry projection, never storage usage,
billing, quota, entitlement, retry policy, or task-state authority. The client
uses the adapter that actually started the task for `runtime`. It copies
`promptTokens`, `completionTokens`, `cachedInputTokens`, `reasoningTokens`
and the served `model` from the last root observation. Requested
`dispatchSelection` provider and model values do not supply these fields.

`steps` lists the first 256 non-context-only usage observations in arrival
order. Each identifies its `scope` as `root` or `subagent` and carries the
served model and token counters the runtime supplied. `stepsTruncated: true`
means more observations arrived. The summary still follows the last root
observation. A call without readable counters can leave a scope-only step.
The SDK keeps the runtime's reporting granularity and never splits a turn
aggregate into calls or sums steps into an invoice total.

`clientVersion` comes only from U4a's process-immutable
`localAgentRelease.version`; no runtime/package/lockfile/path/network fallback
exists. A runner without that identity or a runtime without a qualifying
observation omits the optional block. Terminal usage is defined for the wire
runtime IDs below. Their `inputTokens` retain the adapter's native semantics.

| Runtime | `stepGranularity` | Native `inputTokens` and cache counters |
| --- | --- | --- |
| Pi | `step` | Whole prompt per assistant call, `input + cacheRead + cacheWrite`. Pi's raw `input` excludes both cache counters. `cacheRead` supplies `cachedInputTokens` and `cacheWrite` supplies `cacheWriteInputTokens`. |
| Claude | `turn_aggregate` | `result.usage.input_tokens` is uncached input. `cache_read_input_tokens` and `cache_creation_input_tokens` separately supply `cachedInputTokens` and `cacheWriteInputTokens`. |
| Codex | `turn_aggregate` | Turn delta of the app-server's cumulative `inputTokens`, including cached input. `cachedInputTokens` is the separate turn delta of cache reads. |
| Agy | `turn_aggregate` when reported | The ACP prompt reply supplies a whole-prompt count through OAR's `totalTokens - outputTokens` projection of valid native usage. Context-only updates do not yield terminal usage. |

Pi supplies its served `responseModel`. Claude supplies the single root-agent
`message.model` for the turn when available. Codex and Agy do not populate the
served model in their usage events.
The protocol enforces safe non-negative bounded numbers and a canonical UTC
device timestamp. Cloud records first-terminal-wins as usual and projects the
same typed object from the winning receipt without parsing raw receipt bytes
at callers or coupling it to `TenantStorageUsage`.

### Prepared observation and typed prepared failures

A prepared Execution's `task.complete` and `task.fail` carry one more optional,
strict block, `preparedObservation {requestDigest, initialPromptTokens,
maxPromptTokens}`, present exactly when the Execution observed a provider call.
`requestDigest` is the frozen artifact's own request digest.
`initialPromptTokens` is the prompt of the FIRST provider call — the only call
whose request is D; every later call is an ordinary tool continuation.
`maxPromptTokens` is the largest prompt of any call. Prompt tokens are the
provider's whole prompt, cache reads and writes included. It is deliberately
NOT `TerminalInferenceUsage`: that block stays telemetry, while this one is the
evidence the Host checks its byte-bound ruling against — the Host, not the
device, judges `initialPromptTokens > requestBytes + C`, and the cloud
`TerminalResult` copies the block verbatim for it.

Two typed failures close the prepared lane, both non-retryable and neither
accepted as success. They are classified from numbers only: no provider error
text is read, and the upstream runtime's heuristic overflow detector is not
consulted.

- `context_overflow` — any provider call reported prompt tokens at or above the
  `contextWindow` of the model D was compiled for. The Execution is torn down.
- `usage_unavailable` — the Execution settled with no provider usage observed,
  or a call reported no positive, representable prompt count (Pi leaves a
  call's usage at zeros when the provider streams none, and D is never empty).

Both are stable `task.fail.reason` prefixes, matched with `startsWith`; the
text after the prefix is detail.

### Quiescent runtime disposal

`Session.close()` is a bounded ownership receipt, not a best-effort signal. It
is idempotent and single-flight; it resolves only after the adapter-owned
process tree and task-scoped resources are quiescent. Expected failure is a
typed `RuntimeDisposalFailure` with closed stage `signal`, `quiescence`, or
`cleanup` and an audit-safe reason. It carries no retry disposition.

Bundled adapters create an owned POSIX process group and terminate the group
with TERM-to-KILL escalation; Windows uses `taskkill /T /F`. On POSIX, disposal
and the host-exit sweep also SIGKILL the descendants that left the group, read
from the process table before TERM and before KILL and checked by start time,
as OAR 0.37.0 does. Disposal also ends the descendants observed while the root
ran: the table is read once a second for every running owned root, and an entry
stays remembered while the same process (same start time) lives. This covers a
root that died from an outside SIGKILL or OOM kill, whose tools in groups of
their own are re-parented away from it (#1269). Only a process some read saw
below the root is reached. A process re-parented before any read, or started
within one second of the root's death, is not ended. For example, Claude and Pi
run each shell command in a session of its own, so a background job (`cmd &`)
from a shell that exits at once can outlive `close()` and `daemon.stop()`. The
host-exit sweep reads the table once at exit and does not use the observations.
TaskRunner records
the semantic terminal once, but retains its active entry and Agent home
lease until close succeeds. A failed attempt emits local
`runtime-disposal-failed` evidence and may be retried by shutdown without
publishing a second `task.complete`, `task.fail`, or `task.cancelled`.

## Hosted sealed payload (#654)

A hosted Host can run a task whose task input, task output or both are sealed
end to end. The categories are frozen on the offer as `sealing`
([protocol §2.5](./protocol.md#25-sealed-payload-v1-654-gated-addition)). A web client member
seals the input before it calls `submitSealedAgentExecution` or
`steerSealedTask`. The device opens it, runs the task and seals the output.
The Host stores and returns the sealed members and the plaintext metadata
next to them. It holds no scope key in plaintext, so it cannot open them.

- A missing key, a member that does not open and a policy mismatch are
  refused. Nothing falls back to plaintext. A device that cannot open a sealed
  offer declines it with one of the four sealed decline codes.
- v1 seals `task-input` and `task-output`. v2 (#1045) adds `agent-message`,
  the body of the task's Agent message, which the cloud hands to
  `agentMessage.consumeSealed`, and `memory-projection`, which moves the
  terminal's memory evidence into the `task-output` ciphertext. A memory
  projection grant with `sealing` seals the hosted snapshot under an Agent
  memory scope. The form is frozen: a task or grant that seals a category
  refuses its plaintext form, and one that does not refuses the sealed form.
  Input preparation, drafts, egress payloads and truth `memory` records stay
  plaintext. A sealed task streams no draft.
  [docs/migrations/1045-e2ee-v2.md](./migrations/1045-e2ee-v2.md) lists what a
  Host does to use v2.
- `@byok-sdk/server` has no sealed dispatch: it refuses `sealing` and
  `sealed` with `coordination_input_invalid`.
- The Host's truth route stores a `task.terminal` record as the product
  writes it and does not check sealing. A product that records a sealed
  task's terminal there must write sealed content only.
- [security.md, Sealed tasks](./security.md#sealed-tasks) lists what a sealed
  task still shows the Host (for example the artifact name, the changed memory
  file paths and the model in `usage`) and what sealing does not protect.
  `examples/hosted-bot-collaboration/src/sealed-zero-hit.test.ts` measures it:
  a sealed task's content has zero hits in every store, object, log line and
  observer call that the run writes. The same assertions also run on local
  workerd through a Hyperdrive local connection string in
  `examples/hosted-bot-collaboration-worker/src/sealed-zero-hit.test.ts`,
  including the Worker's stdout/stderr. This local evidence does not replace
  the real Workers + Hyperdrive deployment or device/browser matrix.

## Hosted task cancellation authority

The hosted cloud exposes one tenant-scoped `cancelTask(taskId, reason?)`
control-plane operation. Acceptance is durable and idempotent: the first call
atomically records a cancellation tombstone and appends the existing frozen-v1
`task.cancel` envelope to the target device mailbox. An unknown or cross-tenant
task id fails closed. Retrying cannot change the first reason, timestamp, or
mailbox delivery identity.

An unleased offer becomes `cancelled` immediately and the original offer
envelope is suppressed from later long-poll delivery. A leased attempt
becomes `cancel_requested` until its device processes the durable command,
interrupts the active Session, and returns `task.cancelled`; that acknowledgement
moves the attempt to `cancelled`. The tombstone remains authoritative while a
device is offline, so reconnect cannot start cancelled work.

Cancellation acceptance is also the product terminal-truth boundary. A
concurrent or late `task.complete` receipt may be retained as raw audit evidence,
but it cannot replace the cancelled result or create a review/board side effect.
This does not add a second wire state or a process-kill API: `cancel_requested`
is a hosted attempt-delivery state, while the existing client owns
`Session.interrupt()` and the existing `task.cancel` / `task.cancelled` messages
remain the only device protocol.

## Core pi runtime contract

Pi is a required BYOK capability. The SDK pins the official unmodified
`@earendil-works/pi-coding-agent@1.9.1` plus chord, pi-agent-core, pi-ai and
pi-durable to exactly 1.9.1 (upstream commit
`85d8aa1104042064da11f68c1f77cbd931dbb769`, closureDigest
`f343172863bdccbbb6dc4d3a9e2285163b3286154f4b7fd43408b065fe831a9a`). pi-codemode, pi-mcp,
pi-schema, pi-telemetry and pi-tui reach an install only through the
dependencies of the official packages, which pin them exactly in 1.9.1.
The SDK reads their installed version and does not gate it. Fork aliases and dual runtimes are
retired. `resolvePiRuntimeIdentity()` reads the static dependency projection;
resolved name/version mismatch fails closed. There is no implicit global Pi fallback.
Pi integrations use public APIs except the reviewed ordinary-RPC ingress
parser `AgentSession._throwIfExtensionCommand`
([#1642 decision](https://github.com/aimpact-inc/byok-sdk/issues/1642#issuecomment-6762108942)).
That private dependency is runtime-checked and pinned by upgrade tests; the
host refuses startup if it is unavailable. It is called through a read-only
registry façade, with no copied parser or session-state mutation. Private
imports, upstream patches, copied provider serializers or Session core, and
global monkey-patches remain forbidden.

Every SDK Pi RPC session caps its settings getter at Pi's native `"streaming"`
cache-warming mode, preserving `"off"` without rewriting device settings. Pi
cancels the warmer at settlement and revalidates pending decisions before
dispatch, so a late `"warm"` answer cannot send a refresh after settlement.
Pi 1.5.1 defaults `cacheWarming` to `"idle"`, which re-sends the last request
for up to 30 minutes after a run settled; that spend is invisible to the Host,
so an SDK session warms its prompt cache at most during an active run. Under
`agentUserContext: 'inherit'` a device `"off"` keeps warming off; under
`excluded` the settings are in memory and do not read the device file. A
pi-subagents child is disposed when its run ends, and
`AgentSession.dispose()` cancels its warmer.

Upstream RAFT also embeds the Pi SDK and inherits the user's agent directory.
It does not run the user's installed pi CLI (RAFT mirror commit
`26f77ef97c40d3d91aa2c5e42b0fd66b8bf39fe6`). byok keeps the same split and
runs Pi in a child-process host.

The checked official provenance record (`official-pi-closure.json`) binds the
name, version, tarball SHA-512 integrity, signed provenance and upstream commit of
each of the ten official packages at the pinned release. It holds no file
inventory. Acquisition verifies npm signatures and Sigstore provenance against
the release workflow identity; the record includes the provenance bundles.
The release graph (`check:release-graph`) verifies each retained bundle again,
offline, with the collector's own verification function and the trusted root
bundled in the pinned sigstore package: the Sigstore signature, the certificate
issuer and Pi's `build-binaries.yml` workflow at `refs/tags/v<version>`, the
upstream repository and commit, and a SHA-512 subject equal to the recorded and
locked integrity. This binding is a release-time guarantee; at runtime the
installation checks only the bundle digest.
Isolated release/registry installs require each direct pin at exactly the pinned
version with the locked integrity, prove the coding agent against its official
tarball, and reject fork packages. They read and report the installed version of
each indirect package, and do not gate it. `nativeProvenance` binds the coding
package identity, tarball integrity, provenance digest, the digest of the whole
record (`closureDigest`) and compiler version. Input preparation derives the
runtime identity from the client pin and this record. It does not read the
installed closure, so the identity is the same for an npm install and for a
single-file product (`sdkHelperHost`). A client pin that does not name the
recorded release is a refusal. The SDK does not attest the runtime executable at
launch (ADR-037).

Official coding-agent 1.5.0, like 1.0.4, ships no npm shrinkwrap. The npm
physical root count has not been re-measured for 1.5.0. The local Bun install
has ten resolved physical roots across ten official package names.
The release check verifies all direct instances; no singleton guarantee is claimed.
Cross-instance registration visibility is not proven: pi-ai/compat owns a module-local apiProviderRegistry,
so a future extension calling registerApiProvider on one copy cannot make that
registration visible to another copy. This boundary is deferred in tasks/todos.md
and must be addressed before such an extension is admitted.

Dispatch and private conformance execution require Node.js >=24.22.3 (`.node-version`). Keys remains
outside the dispatch dependency graph and delivers credentials through its existing
separately installed launcher boundary.

The package manager is not the runtime authority. This repository uses Bun
1.5.0 with its isolated workspace linker and one committed `bun.lock`.
Downstreams install the standard npm registry artifacts with their chosen npm
client; published library/CLI execution requires Node.js 24.22.3 or newer.
The device daemon may also be shipped as a Bun-compiled single-file launcher;
this repository verifies that optional recipe and Bun custody/crash paths.
Those focused guarantees do not claim general Bun runtime compatibility for
all SDK library/composition APIs. A single-file launcher has no installed pi
package to resolve. An interpreter + bundle product or a Bun-compiled product
ships official pi through `sdkHelperHost` and a Pi asset root made by
`copyPiRuntimeAssets`; see the single-file product contract below. This
repository does not verify pi in a Node SEA payload.

The pi RPC boundary is also version-specific. `message_update` is delta-only;
BYOK assembles progress from `assistantMessageEvent.delta`. `agent_end` closes
one low-level agent run and is not task completion. Only `agent_settled`, which
arrives after automatic retry, compaction, and queued continuations are done,
maps to BYOK `turn_end`. The SDK does not carry parallel 0.74.x semantics.

## Live activity timeline product boundary

The SDK product boundary includes React-free deterministic **Live Activity
Timeline** folds in `@byok-sdk/cloud` (`replayTimeline`,
`replayApprovalTimeline`, `todoProgress` and their snapshot/item types). V1 is a
bounded, lossy, read-only projection of task activity. It is not a conversation
transcript, a durable event log, a browser application, or a message-composition
runtime. The folds are React-free and deterministic: they turn typed activity
and approval tails into BYOK-owned snapshots and own no network, authentication,
persistence, or presentation.

The staged implementation has three authorities. Protocol events carry
observations, the typed activity tail is the one bounded read model, and the
host BFF is the browser security boundary. Multi-tenant hosts read raw tails via
`ByokCloud.readActivity` / `readApprovalTimeline`, apply redaction, and fold
with `@byok-sdk/cloud`. Single-tenant embedded hosts read folded snapshots
directly via `ByokServer.tasks.timeline` / `tasks.approvals`, with snapshot/item
types and `todoProgress` re-exported from `@byok-sdk/server`.

### Tool observation contract

An embedded Host can read a live task's direct MCP observations through the
[in-process task MCP observation index](#in-process-task-mcp-observation-index).

The first protocol slice adds only additive optional observability fields:

- `tool_use.mcp?` and `tool_result.mcp?` carry `{ server, tool }`, structured
  `tool_use.input`, and canonical `CallToolResult` `tool_result.output`
  (`{ content, structuredContent? }` via `mcpCallToolResultOutput`, preserving
  `snapshotRef` payloads in `readTaskMcpObservations`) across all eight bundled
  adapters when authoritative MCP identity is available:
  - `pi` (ordinary, prepared, and durable lanes), `agy` (`mcp_<server>_<tool>`),
    `cursor` (`mcp_<server>_<tool>` and `mcp__<server>__<tool>`), `grok`
    (`<server>__<tool>`, `mcp__<server>__<tool>`, plus explicit
    `use_tool` and `CallMcpTool` `{ server, tool }` envelopes resolved via
    `resolveAdmittedMcpIdentity` and `rawOutput.type === 'MCP'` unwrapping),
    `opencode` (`<server>_<tool>` and `mcp__<server>__<tool>`), and `dsh`
    (`mcp__<server>__<tool>`) declare `requiresMcpToolsetToolObservation: true`
    and resolve exact admitted names through `mcpEventIdentities`. Any
    flattened name shared by two distinct `(server, tool)` pairs is nullified;
    no prefix splitting or title guessing is performed.
  - `claude` admission does not probe. At the first `mcp__` tool call of a
    Claude process, the adapter sends Claude's own `mcp_status` control
    request. Only the task-projected toolset servers get an identity, and only
    when Claude reports the configured stdio `command` and `args` or HTTP `url` the
    SDK wrote for that server. A runtime name shared by two reported tools gets
    none. A failed or late answer (5 s) leaves the field absent; the task
    continues.
  - `codex` projects native `mcpToolCall` `server` and `tool` for every server
    it runs, SDK helpers included; whether helpers should carry it remains an
    open owner decision (#633).
  Builtins and unmapped runtime labels (such as OpenCode v2 `execute`) are not
  assigned MCP identity. These fields describe events, not tool authorization
  decisions. `docs/protocol.md` §11.7 lists the source per adapter.
- `tool_use.toolCallId?: string` and `tool_result.toolCallId?: string` identify
  the same native tool call. A generic `id` is forbidden because envelope IDs,
  RPC request IDs, and approval IDs have different authorities.
- `tool_result.isError?: boolean` is the only runtime-neutral tool outcome
  authority. `false` projects to `output-available`, `true` to `output-error`,
  and absence to `output-unknown`. Consumers must not inspect opaque provider
  output, exit text, tool names, timing, or adjacency to recreate this value.

Bundled adapters map native IDs and outcome flags only from their pinned runtime
contracts. If a bundled runtime contract requires a field and the frame omits or
malforms it, that is a typed adapter authority failure, not an `unpaired`
fallback. Anthropic's `tool_result` block defines `is_error` as optional with a
default of `false`, and Claude Code omits it on a successful MCP call, so the
claude adapter projects an MCP `tool_result` that carries a payload (`content`
or `structuredContent`) and no `is_error` as `isError: false`. It projects
`true` for `is_error: true`, for `tool_use_result.isError: true`, or for an MCP
result with no payload. A non-MCP claude `tool_result` keeps `is_error` as
observed, so its absence stays absent; the claude `result` frame is a Claude
Code contract field and a missing `is_error` there stays a fail-closed terminal
failure. The BYOK fields remain optional so older wire peers and honest custom
adapters can omit observations they do not have. A reader that receives no
`toolCallId` renders an explicit `unpaired-use` or `unpaired-result`; it never
pairs by FIFO, tool name, payload content, or time proximity.

Approval does not reuse tool-call identity. The existing `approvalId` on
`task.await_approval` and `task.approval_resolved` remains the sole approval
authority. Cloud retains both lifecycle messages in a separate bounded
`ApprovalTimelineTail`; the timeline folds in `@byok-sdk/cloud` project that
stream separately from activity as described below.

### Bounded approval lifecycle authority

Approval observations do not enter `ActivityTail`; no `AgentEvent` carries an
approval. The protocol has no monotonic order key shared by
`task.progress`, `task.await_approval`, and `task.approval_resolved`, so cloud
must not fabricate a cross-stream total order. Instead, the approval store
assigns a monotonic per-task `revision` in arrival order and preserves the
source envelope ID, host receive time, request summary and native
`approvalId`, or the exact resolution decision, resolver and resolution time.

`readApprovalTimeline()` is a host control-plane read returning a bounded,
lossy tail with `dropped`, `capacity`, `expiresAt`, and its revision cursor. It
is observation authority, not a durable audit log and not an approval action
surface. `CloudStores` therefore gains one required `approvals` port in the
coordinated SDK release; there is no optional no-op store or dual authority.
Wire v4 requires a non-empty `approvalId` on `task.await_approval`, and the
cloud persistence authority also rejects empty or whitespace-only IDs.
Cloud does not infer `pending`, `approved`, or `rejected`, pair by adjacency, or
associate an approval with a tool call. The separate pure UI fold projects
`approval-requested | approval-responded`, `pending | approved | rejected`, and
`paired | unpaired-request | unpaired-resolution`. It correlates only by native
`approvalId`; resolution-before-request converges, while a missing request ID or
an unmatched resolution stays explicit. Reusing one ID for conflicting request
or resolution authority fails closed. Replay and incremental folding are
deterministically equal and exact overlap is idempotent. Persisted request
summaries are capped at 16 KiB of UTF-8 data so the count-bounded JSONB tail is
also byte-bounded in practice.

### Typed bounded activity authority

The public activity authority is a typed bounded tail; the former
`ActivityEntry { at, detail }` string shape is removed. Each entry retains
`sourceEnvelopeId`, `taskId`, `batchSeq`, `eventIndex`,
`receivedAt`, and the parsed `AgentEventOrUnknown`. Event identity is
`(sourceEnvelopeId, eventIndex)`; ordering and gap detection use
`(taskId, batchSeq, eventIndex)`. Dedup identity and display order are distinct
contracts.

`readActivity()` is the single host control-plane read port and returns the
typed bounded tail with `dropped`, `capacity`, `expiresAt`, and a revision or
cursor. There is no parallel legacy string endpoint, dual-write, or reader that
parses historical `detail` strings. Because the tail is explicitly ephemeral,
the deployment migration stops old writers and waits one full activity TTL
before enabling the typed reader and writer; expired hints are discarded rather
than translated into new semantics.

A task's log and approval timeline close in the same commit as the attempt
write that first closes the task's output: its first terminal, or an accepted
Host cancellation, also of a claimed task. Later progress, artifacts and
approval reports are refused with `task_settled_by_cloud`, a pending request
can no longer be decided, both expire ten minutes after that instant, and no
read, replay or later terminal renews them (#1113 A3).

A task events wake hints that a task's state, activity log or approval
timeline changed, after the commit and with no content: it names only the
tenant and task, and a reader re-reads the sources. In-memory and embedded
SQLite stores signal their own `taskEventsWake`. Postgres also emits the hint
through migration 0036's triggers, but the SDK ships no listener for it: a
Postgres Host injects `createInProcessTaskEventsWake`, so a commit on another
instance reaches a reader at its next re-read, within `fallbackMs` (5 seconds by
default) (#1113 A4).

Unknown event types retain their original event index and render as neutral
placeholders. Known but malformed variants fail closed. Each `progress.text`
remains an ordered fragment. The fold may group adjacent fragments for view
organization but preserves every fragment boundary and never claims a canonical
assistant message without a future `messageId`, `textMode`, and message-boundary
contract. Dropped count, detected gaps, capacity, and expiry are user-visible
state, not logging details the UI may hide.

### Host and scale boundary

The SDK cloud does not expose a device-authenticated browser GET for this
feature. A consuming host BFF resolves the SaaS user and tenant, calls the host
control-plane read port, applies content and secret redaction, then serves its
own browser API or stream. Raw tool input and output never gain browser authority
from possession of a device credential.

In a multi-tenant host BFF, browser input names only a task; host authentication
and authorization resolve the tenant, `readActivity()` and
`readApprovalTimeline()` read inside that binding, mandatory per-stream
redaction runs before either fold (`replayTimeline` / `replayApprovalTimeline`
from `@byok-sdk/cloud`), and the host serves separate sanitized `activity` and
`approvals` snapshots. Approval summary content may be redacted, but native
approval identity, revision, decision, resolver, and resolution time may not
change. A missing approval tail does not create an approval or retention claim.
Authentication, authorization, and both tenant-scoped reads happen before a 304
response. The SDK does not define an approval action browser route, SaaS
identity provider, public browser route, SSE lifecycle, or `ThreadMessageLike`
contract.

The embedded server's `tasks.events` reads this same activity log, so it is
not a second projection authority: its Agent progress and artifacts are the
log's entries, resumable by a cursor across a restart (see
[Embedded per-task event feed](#embedded-per-task-event-feed)). A hosted Host
reads one task's progress with `readActivity(tenant, taskId, { after })`.

At 10x activity volume, the first expected pressure is whole-row JSONB tail
updates, per-task hot-row contention, and host polling—not the bounded O(events)
fold. Store conformance and a targeted burst test gate the typed-tail slice. If
the hint store or polling transport fails that envelope, the remedy is a
replaceable activity store or host transport, not a second projection authority
or a general-purpose UI runtime framework.

### Device assertion exchange for durable connector binding

A connector may use a device assertion to authenticate one setup or binding
operation, but the assertion is never the connector's long-lived login state.
The host exact-matches its configured issuer, product and single audience,
resolves the current non-revoked device row, verifies the signature and time
window, then atomically consumes the JTI before returning the row-derived
tenant/product/device principal. A replay or replay-authority outage fails
closed. Binding failure after authentication spends the assertion and requires
a newly issued one.

Only after that exchange may host glue create its durable connector profile or
session. Provider refresh tokens remain in the connector's OS credential store;
they do not enter the assertion envelope, replay ledger, core stores, or cloud
store bundle. BYOK device revocation blocks future assertion exchanges but does
not claim to revoke or delete an already established provider credential.

### Task-scoped tool authority (`byok-task-assertion-v1`)

An embedded Host can use the task ID returned by `verifyHostMcpTaskAssertion`
to read the [in-process task MCP observation index](#in-process-task-mcp-observation-index).
For a Host-reserved toolset attached locally through
`DaemonConfig.readerToolsetDefaults` (which does not appear in wire
`requiredToolsets`), `verifyHostMcpTaskAssertion` accepts
`readerDefaultToolset: true` on `VerifyHostMcpTaskAssertionInput`: it requires
the frozen offer to carry `homeAccess: 'memory-reader'` and fails closed on
writer offers with `toolset_not_offered`; when `readerDefaultToolset` is
omitted, `offer.payload.requiredToolsets` must include the asserted `toolset`.

A host toolset server the SDK runs for a task can authenticate an individual
tool invocation as that task, rather than only as the device. The credential is
a separate signed envelope, `byok-task-assertion-v1`, carrying the task, the
frozen offer's AgentRef and the frozen toolset alongside the device claims. It
is not a device assertion with extra fields, and the two are not interchangeable
in either direction: a device envelope presented on this lane authenticates as
nothing, and this lane never falls back to a device assertion. The device
assertion exchange above is untouched and keeps serving its own consumers.

A Host toolset server that calls `requestTaskAssertion` must declare
`taskContext: true` on its stdio server entry in `DaemonConfig.mcpToolsets` or
`DaemonConfig.hostReservedToolsets`. During
task execution the daemon appends the context path after the declared server's
configured `args`. Servers with no declaration start with exactly their
configured `command` and `args` and receive no nonce or context file.
Host toolset MCP entries carry no environment block.

When the task assertion lane is available, the declared server's path names a
mode `0600` file in the Execution's scratch directory. It holds one opaque
nonce per `(task, server)`, with the store directory and product id needed to
reach this daemon. The daemon alone mints the nonce and writes the file. A
Host's toolset registry can name a file. Only the daemon can put a valid nonce
in it, so configuration alone cannot forge one.
The nonce is the child's evidence to the daemon that it is the process the
daemon started for that task. The nonce stays out of prompts, logs, audit
records, and messages to the server. The file is private to the OS user.
Other processes running as that user can read it while the task runs.

A declared server accepts the extra last argument and passes it as
`contextFile` when it calls `requestTaskAssertion`. It must not read the file
at startup. The API reads the internal format when called. When the lane is
unavailable the path names no file and the call returns `context_token_invalid`.
The admission `tools/list` probe always uses the configured argv. A declared
server can distinguish the probe from a task launch by counting its arguments.

A child exchanges its context file for one short-lived assertion per invocation
through the daemon's `task_assertion.issue` control method, which resolves the task,
AgentRef and toolset from its own registry entry — a caller may not send them.
Every invocation, including a transport retry, takes a fresh assertion with a
fresh JTI; TTL is the device lane's existing ceiling, not a second formula
derived from a task's unpredictable lifetime. The daemon stops signing as soon as
the task's local authority ends (an accepted cancel, any terminal, shutdown).
That is a second fail-closed layer, not the authority: the host's own cancel/End
commit is the point after which no new tool call may be admitted.

The host verifies the assertion with the same discipline the device lane uses —
strict parse, current non-revoked device row, signature, exact issuer, product
and audience, valid time window and TTL, then one atomic JTI consumption — and
the SDK ships that composition. The two lanes share one replay authority, but the
replay key carries an envelope-kind segment, so the same JTI presented on each
lane occupies two key slots, neither can burn the other's, and the two kinds of
credential stay distinguishable in an audit ledger. A replay store that cannot
answer fails the authentication; it never downgrades it. Whether the claimed
task, AgentRef and toolset belong to this execution, and whether that execution
still permits a new tool call, stays the host's decision — the SDK's answer is
only that the claims are authentic and spent once.

Availability is a declaration on two independent channels, both required. A
deployment names `host-mcp-task-context` in its capability declaration, and only
once its host side actually implements the verification; a device advertises the
same capability string in its connection handshake, and only once it can both
sign and read that deployment declaration. A device that does not advertise it is
explicitly unavailable for this lane — never a reason to accept its device
assertion instead. While either channel is silent the daemon mints no nonce at
all and writes no file. A declared server still receives the trailing context
path. It names no file, so `requestTaskAssertion` refuses with
`context_token_invalid`.

## Skill pack delivery

A SaaS product using this SDK can distribute curated, declarative content — an
`agentskills.io`-compatible `SKILL.md` plus its static companion files — to the
coding agents running on its users' machines. The channel is pull-based: a
deployment publishes a tenant-scoped catalogue, and a paired device fetches,
verifies and installs from it. Nothing is pushed into a task.

Availability is a declaration, not a discovery: a deployment that serves the
channel names `skills.pack` in its capability declaration, and a device that
does not read that name installs nothing and reports why. There is no probing of
endpoints and no interpretation of status codes.

A skill pack carries content and nothing else. Its manifest has no field for a
command, an entrypoint, a hook, an environment variable, or a credential, and a
manifest carrying one is rejected rather than ignored. The same rule applies to
the `SKILL.md` frontmatter, which may declare only a name, a description and a
license (the terms a published skill is shared under; it asks nothing of a
runtime, #2896). A frontmatter value is one line: plain, single-quoted (`''` is
a quote) or double-quoted (`\"` and `\\` are the only escapes). A local skill
folder may also declare `compatibility`, `metadata` and `allowed-tools`; the
daemon cuts them out before a runtime sees the file.

A pack holds at most 128 files and 4 MiB in total, 256 KiB per file
(`SKILL_PACK_MAX_FILES`, `SKILL_PACK_MAX_BYTES`, `SKILL_PACK_FILE_MAX_BYTES`).
Each path segment starts with a letter, a digit or `_` and holds only those,
`.` and `-`, so `__init__.py` passes while `..`, dotfiles and option-like
names do not. The limits hold Anthropic's published Excel, Word and
PowerPoint skills (owner decision 2026-12-08, #2896).
This is the credential-isolation boundary stated in a second place: the channel
cannot deliver something to execute, so no downstream host has to decide whether
to execute it.

Every limit the channel declares is enforced where the bytes arrive. The device
checks each file's path against a relative-path rule that cannot express a
parent-directory hop or an absolute path, measures each file and the pack total
in bytes against fixed caps, verifies each file's sha256 against the manifest,
re-derives the pack's own content hash from its file rows, and validates the
entry file's frontmatter. Any failure refuses the whole pack; there is no
partial install and no degraded mode.

An installed pack lives in the SDK's own store under
`<dataDir>/skill-packs/<name>/<content-hash>/`, with a `lock.json` recording the
content hash, the source deployment, the install time, and the file list, plus
an append-only audit line for each install, refusal, and projection. Because the
revision directory is content-addressed and the lock is written last, a
re-install of unchanged content is a no-op and an interrupted install never
replaces a working pack.

Where a vendor CLI keeps its skills is host policy, not SDK policy. The SDK owns
its store and exposes two calls — list what is installed, and project one pack
into a directory the host names. Projection copies bytes rather than linking
them, and re-verifies each file against the lock on the way out; the SDK never
writes into `~/.claude/skills` or any equivalent directory on a host's behalf.

## Task-scoped skills

A SaaS task may require one or more host-configured skills without putting
local paths, pack names, or skill files on the SaaS wire. The Agent offer names
them in its optional `requiredSkills` field: 1–16 unique logical `SkillId`
values (`1–128` characters, `/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/u`, the same
vocabulary as `ToolsetId`). The field is a gated wire addition: the server and
hosted cloud send it only to a device that durably advertises `skill-selection`
and refuse the task before attempt or mailbox creation otherwise. Sealed offers
keep `requiredSkills` visible in plaintext and still require `skill-selection`.

In v1 the wire carries no `configuredSkills` inventory on `conn.hello` or
presence; it carries only the `skill-selection` device capability flag and the
per-runtime `RuntimeCapabilities.skills` bit (`conn.hello`, presence
`PresenceRuntimeCapabilities`, and `task.claim`). Local hosts inspect and
update the registry through `Daemon.status().skills` and
`Daemon.reloadSkills(...)`.

### Local skill registry and bytes-locked snapshot

The device operator configures logical ids in `DaemonConfig.skills:
Record<SkillId, SkillSource>` (at most `CONFIGURED_SKILLS_MAX_ITEMS = 64`),
where each `SkillSource` is either `{ path }` (an absolute path to a `SKILL.md`
file or skill directory) or `{ pack }` (an installed skill-pack name). Registry
construction and reload are synchronous so `createDaemon` stays synchronous;
same-content reload is a no-op and an invalid reload keeps the previous
snapshot.

Skill content follows the skill-pack content-only rules everywhere: `SKILL.md`
frontmatter declares only `name`, `description` and an optional `license`; executable, entrypoint,
hook, environment and credential fields are rejected. A `{ path }` source may
also declare the other public Agent Skills fields, `compatibility`, `metadata`
and `allowed-tools`. They never take effect: projection writes the `SKILL.md`
without them, because a runtime reads that file itself and would honor
`allowed-tools`. A `{ pack }` source with one of them is rejected. In all sources,
relative-path safety plus per-file and total byte caps are enforced where bytes
are read.

Each validated registry snapshot locks the actual bytes to project, not mutable
names: every resolved skill records its canonical relative file list, per-file
SHA-256 and byte length, and an aggregate content hash. A `{ pack }` source
pins the exact installed content-hash revision directory
(`<dataDir>/skill-packs/<name>/<content-hash>/`), never the mutable name lock.
The registry revision changes only when effective content changes. Retention of
older pack revisions is unchanged in v1; if a pinned directory is removed
outside the daemon, pre-claim projection declines.

### Pre-claim admission, projection, and lane rules

Before claiming an offer carrying `requiredSkills`, the daemon resolves every
requested id from one registry snapshot and checks that the selected runtime
declares `descriptor.capabilities.skills === true`. A missing id or a runtime
without `skills` declines non-retryably before claim; there is no fallback to a
skill-less runtime.

Pre-claim projection (async) copies each resolved skill from the admitted
snapshot into a task-scoped directory under `<index>-<id>` subdirectories (so
no Windows reserved device name becomes a directory segment), re-verifying
every file's byte length and SHA-256 against the snapshot. Missing or modified
bytes decline non-retryably before claim rather than running new content under
an earlier snapshot's revision. Pack-backed projection waits for the shared
`skill-pack-store` gate within the offer's startup deadline. A store that
remains busy produces a retryable pre-claim decline. The daemon passes `{ id, name, description, dir }[]`
to the adapter at start. Skills are forbidden in the internal dreaming `memory`
lane. User-level skills keep loading beside Host
skills; `isolation.userSkills` stays a fixed adapter fact with no per-task wire
field.

- **Prepared offers** structurally refuse `requiredSkills` in one place: the
  protocol `offerRule` (`a prepared offer carries no requiredSkills`), and
  `AgentInputPreparationPayloadSchema` carries no `requiredSkills`.
- **Native sessions** (`nativeSessions`) refuse `requiredSkills` through
  `offerSelectionViolation` (`native_sessions_selection_invalid`).
- **Durable lane** refuses `requiredSkills` before claim via
  `PI_DURABLE_RUNTIME_CAPABILITIES.skills = false`.

### Runtime support and native skill directories

All executor runtimes admitting `skills: true` (non-durable Pi, Claude Code,
Codex and agy) support skills by staging them into each runtime's native skill
location (`additionalSkillPaths` for Pi, an isolated `--plugin-dir` inside
execution scratch for Claude Code, and `<workspace>/.agents/skills/` via
`workspaceTaskSkills` for Codex and agy, cleaned up on scratch release; ADR-057
D2), while keeping runtime-contract verification that selected skills reach the
model. When a Host's `resolveOfferOptions` returns `cloudflareCli`
(`{ binDir, skillId, skillDir }`) for an offer, the daemon validates it once,
prepends `binDir` to task `PATH` and stages the `skillDir` skill as `skillId`
on ordinary `memory-reader` offers (ADR-058 D1).

There is no compatibility path for the older skill seams:
`runtimes.pi.agentSkillPaths` and `PiAdapterOptions.agentSkillPaths` are
removed (a Host wanting a skill in every task lists it in its templates), and
`projectSkillPack` folds into pre-claim projection while `installSkillPacks`
continues to populate the store referenced by `{ pack }` sources.

### K8 Bot skills

In `@byok-sdk/bot-collaboration`, `BotProfile.skills` is Host-owned only (Main
Bot LLM actions do not gain a `skills` field). When assembling a task offer, a
model template's `requiredSkills` and the Bot's `skills` merge as a
deduplicated union with template entries first; a merged list above 16 ids is
refused.

### K8 Bot threads (#2712)

[ADR-057](adr/ADR-0057-bot-threads.md) (with [ADR-046](adr/ADR-0046-bot-shape-agent-unit.md),
[ADR-064](adr/ADR-0064-model-profiles-and-provider-selection.md),
[ADR-058](adr/ADR-0058-external-effect-tools.md),
[ADR-059](adr/ADR-0059-watch-triggers.md) and
[ADR-0083](adr/ADR-0083-remove-cross-bot-delegate.md), revised under #2856 and #3049) is the decision
record. One Bot maps 1:1 to one Agent home, one persona, one long-term memory
(`MEMORY.md`, `notes/`) and one writer, while running multiple task threads in
parallel as `memory-reader` workers:

- **Three-tier division.**
  - **`main` (coordinator)**: each Bot has exactly one `main` thread
    (`mainThreadId(botId)`), created with the Bot and never closed. It is the
    Bot's sole daily conversation writer (sharing the single-writer home rule
    with dreaming and persona projection). It communicates with the user,
    decomposes work, chooses a `provider` to open worker threads, routes user
    messages to threads, receives thread reports and writes long-term memory via
    `memory_save`. It keeps read-only tools and scheduling/routing actions only,
    omitting `confirmable_action` and `continue_thread`. Coordinator
    eligibility is declared by `RuntimeAdapterDescriptor.coordinator`.
    For offers carrying `coordinator: true`, `'tools-off'` adapters (Claude
    Code, ordinary Pi, Codex) disable native
    file-write/shell tools and restrict MCP/connector servers behind a read-only
    `McpLoopbackGateway`; `'prompt-only'` adapters (`agy`, runtime enforcement
    tracked in `#2874`) rely on coordinator prompt, skills and post-run
    `agentHomeMemoryChange` audit; runtimes without `coordinator` cannot serve
    as `main` (ADR-057 D2, ADR-064 D6).
  - **Worker threads (non-`main`: `owner`, `bot`, `routine`,
    `watch`)**: one thread per task, running **in parallel** as
    `homeAccess: 'memory-reader'`, resuming sessions across Turns in a pinned
    `<home>/.byok/runs/<taskId>/` run directory, with write access to Bot
    resource folders and all Bot-enabled execution tools (`agent-browser`,
    `cua-driver`, `cf` CLI, shell, enabled MCP connectors) under per-tool
    permissions (ADR-058). Each thread independently binds its selected
    `provider` (runtime and model; ADR-046 D2, ADR-064). System prompts split by
    role into coordinator (`main`) and worker-thread prompts.
  - **K8 / Host (single source of truth)**: owns thread records, two-way
    mailbox, per-thread single-active ordering, Bot and device concurrency
    slots, pure status derivation and provider re-validation. Core K4 does not
    know about threads: it serializes writers per Agent and dispatches all
    eligible `memory-reader` intents (`fifoHeads`), and the hosted example's
    lock likewise serializes writers only. Each Bot manages only its own
    threads; cross-Bot collaboration happens at the Host layer via desktop BBS
    groups and explicit forwards (ADR-0080, ADR-0083).
- **Host base instruction (#2922).** Every frozen Bot Turn instruction is the
  role prompt, then the `instruction` of the Bot's execution template (the
  Host's base instruction, such as how its product presents answers), then
  `Request:` and `ContextPack:`. It applies to `main`, worker threads, watch
  hits on every runtime. The Host admits only text there, and
  construction and `setModels` refuse a template whose instruction would leave a
  Turn over `instructionMaxBytes`. `host-kit` `botTurnInstruction`
  takes the same `hostInstruction`.
- **Thread record and root inheritance.**
  `Thread { id, botId, title, origin, state, lastTurnOrdinal, provider?, reason?, session?, parentThreadId?, createdAt, closedAt? }`,
  with non-blank `title` (≤ 80 code points), `origin` one of `main`, `owner`,
  `bot`, `routine` and `watch`, `state` `open` or `closed`, and
  `ThreadSession { provider, runtimeId, profileRevision, sessionRef }`. Every
  Turn gets an immutable `threadId` and a 1-based `ordinal` at insert.
  The thread's `lastTurnOrdinal` keeps increasing through retention. Every
  terminal path writes ledger commit sequence `endSeq` and Host clock timestamp
  `endedAt`. New roots start on `user`, `answer`, `routine`, `watch`,
  and owner-forwarded Turns; `continuation`,
  `action_result`, `thread_open`, `thread_report`, `thread_message` and
  Bot-forwarded Turns inherit root (`thread_report` debounce and coalescing are
  strictly per `(botId, root)` so different roots never merge). There is no
  default thread: `input(key, input, { threadId })`, `inputRoot(key, { threadId })`
  and `forward(ref, { botId, threadId, ... })` require an explicit `threadId`
  (IM adapters route to `main` explicitly).
- **Resource folders and memory isolation.** Bot resource folders are passed per
  reader offer via `DaemonOfferOptions.resourceFolders` (up to 32 entries of
  `{ path, access: 'read' | 'write' }` with absolute paths outside the Agent
  home) on adapters declaring
  `RuntimeAdapterDescriptor.readerResourceFolders: true` (Claude Code via
  `--add-dir`, Codex via `workspace-write` writable roots and
  `additionalDirectories`, ordinary Pi via its internal reader home guard, and
  agy using the first writable Git worktree in Host order as its primary `cwd`
  with no `--add-dir`; non-Git resource folders decline before claim on agy
  with `unsupported_input` / `resource_folder_requires_git_on_agy`, and
  non-reader, prepared or non-supporting adapters decline before claim with
  `unsupported_input`). Uploaded files share a read-only resource directory.
  A read-only entry uses its source directory. When a writable resource folder
  is a Git repository, the daemon
  creates one detached Git worktree per repository inside the thread run
  directory at `<runDir>/.byok-resource-worktrees/<sha256(source)>` (with
  `core.hooksPath` disabled), reuses it across session resumes and reclaims it
  under the idle Agent-home lease after unpinning
  (`reclaimReleasedReaderWorktrees`), returning deliverables via branch or
  report; for non-Git folders, `main`'s prompt dispatches at most one mutating
  thread at a time with no hard file lock.
  Worker reader offers omit `memory_save` and keep the Agent home read-only via
  runtime sandboxes on Claude Code and Codex, the internal Pi reader guard on
  ordinary Pi, and post-run audit on agy.
  `agentHomeMemoryChange` is audit-only: `reader-attributed` never fails the
  Turn; it attaches a `memoryWarning` fact alongside thread status and reports
  to `main`. Facts meant for long-term memory go in thread reports so `main`
  decides whether to call `memory_save`.
- **Cross-Turn session resume and pinning.** `Thread.session` is written at Turn
  terminal sync; subsequent Turns on non-routine threads compare
  `Thread.session` (`provider`, `runtimeId`, `account`, `profileRevision`) against the next
  offer before freezing. Resumed Turns pass `sessionRef` so the daemon reuses
  the reader handoff and `<home>/.byok/runs/<taskId>/` run directory, and send
  an incremental ContextPack (new turns, cards and questions since the previous
  ended Turn; home memory files are always read live). Breakpoints split into
  two paths (ADR-057 D4):
  1. **K8-visible breakpoints go straight to `fresh`**: when provider
     (`retarget`), runtime (`runtime_changed`), account (`account_changed`,
     ADR-066) or Bot `profileRevision` (`profile_changed`) changed, K8 offers `session: { mode: 'fresh' }`
     directly and records `sessionReset`. A close moves `Thread.session` into
     the close's `ThreadCleanupIntent`, so the first offer after `reopenThread`
     is `fresh` and records `sessionReset: 'reopen'`; later offers resume
     normally. A late terminal of a Turn in a close's `waitingTurnIds` records
     its `sessionRef` on that cleanup only, never on the reopened thread.
  2. **Device-side resume decline (`reader_session_unavailable`)**: when the
     daemon declines a resume offer with non-retryable
     `code: 'reader_session_unavailable'` (`AgentHomeReaderRunMissingError` or
     `AgentSessionHandoffMismatchError`), both local K8 and the hosted example
     (`retryDeclinedResume`) clear `Thread.session`, restore consumed rejected
     actions, record `sessionReset: 'resume_failed'` and resubmit the Turn once
     as `fresh` under intent key `<turnId>:fresh` (`turnIntentKey`); sync,
     cancellation, outcome application and status follow the replacement, and
     the Turn fails only if that fresh replacement fails.
  Routine occurrences (both plaintext and sealed) always start with
  `session: { mode: 'fresh' }`; existing plaintext routine threads receive
  `ContextPack.threadDigest` with no `sessionReset`. Any fresh Turn on an
  existing thread carries `ContextPack.threadDigest` (`conclusions` from recent
  ended Turns and `openItems` from unanswered questions and pending/running
  cards). K8 pins active thread sessions via
  `Daemon.pinReaderSessions(agentRef, sessionRefs)` (up to
  `BOT_ACTIVE_THREADS_MAX = 16`, strictly below the 32-run / 7-day retention
  cap) so cleanup skips pinned run directories; closing or auto-closing tracks
  unpinning and worktree cleanup through durable `ThreadCleanupIntent`
  (`waiting_turn` while a submitted Turn is still running, transitioning to
  `ready` once settled; consumed via `readyThreadCleanups()` and
  `completeThreadCleanup()`). Context compaction is handled
  natively by each runtime with no Host turn limit. Only adapters declaring
  `readerResourceFolders: true`, `capabilities.resume: true` and
  `!capabilities.durableLane` (non-durable Pi, Claude Code, Codex, agy)
  enter the executor whitelist; durable Pi, dsh, Grok, Cursor and OpenCode v2
  are excluded.
- **Concurrency, slot reservation and writer projection drain.**
  - K8 enforces per-thread single-active execution (submitting a thread's next
    Turn only after its previous Turn settles) so a session is never resumed
    concurrently.
  - Defaults: per-Bot concurrent worker Turns `BOT_THREAD_CONCURRENCY = 8`;
    daemon per-home reader cap
    `DEFAULT_MAX_CONCURRENT_READER_ATTEMPTS_PER_AGENT_HOME = 8` (matched to
    `BOT_THREAD_CONCURRENCY`); device concurrency `DEVICE_CONCURRENCY = 16` /
    `DEFAULT_MAX_CONCURRENT_TASKS = 16` (user-adjustable in Settings); active
    threads cap `BOT_ACTIVE_THREADS_MAX = 16` (counting only `working`,
    `waiting` and `needs_you` threads); `MAIN_RESERVED_SLOTS = 1` reserved at
    device level for any `main` Turn (owner input or report Turn), which
    worker-thread Turns never consume.
  - No account-level concurrency cap is enforced: `main` balances across
    providers using quota summaries and active-run counts, while runtime quota
    failures mark the provider `exhausted` immediately (ADR-064 D5).
  - Excess worker Turns stay unsubmitted with status `waiting`
    (`concurrency_full`). Reader intents enqueue with single-attempt K4 retry
    (`retry: { maxAttempts: 1, delaysMs: [], retryFailures: false }`). K8 never
    relies on daemon `agent_home_reader_busy` as a queue; encountering it is
    audited as a Host defect.
  - When a persona projection is pending for a Bot, K8 pauses submitting new
    worker-thread Turns for that Bot until running readers finish so persistent
    readers cannot starve projection.
  - Coalescing keeps one open `InputBatch` per `(botId, threadId)` with `busy`
    computed per thread (`main` busyness depends only on `main`). Within a
    thread, owner input queues ahead of autonomous Turns (`thread_open`,
    `thread_message`, `forward`, `routine`, `watch`) without
    interrupting a running Turn.
- **Two-way mailbox and automatic routing.**
  - Star topology: worker threads never message each other directly; cross-thread
    coordination goes through `main`.
  - Thread → `main` report inbox: when a worker Turn ends in
    `ready_for_review` or `needs_you` (including failure or
    `provider_exhausted`) or triggers `memoryWarning`, K8 appends an immutable
    report `{ threadId, status, reason, summary, turnId, root, authority }`
    (`summary` snapshot ≤ 300 code points, independent of Turn retention) to
    `main`'s inbox. `status_note` updates the overview without creating a report
    or Turn. Reports debounce for 3 seconds (`THREAD_REPORT_DEBOUNCE_MS`) and
    coalesce strictly per `(botId, root)`: at most one undispatched
    `source: 'thread_report'` Turn exists per `(botId, root)` (taking the lowest
    `authority`), and reports from different roots never
    merge. An undispatched owner `user` Turn on `main` consumes pending reports
    of its own root only (marking any undispatched same-root `thread_report`
    Turn delivered); pending reports from other roots remain unconsumed, appear
    read-only via `latestReportSummary` in `main`'s `threads` overview, and
    materialize their own `thread_report` Turns once their debounce elapses.
  - `main` → thread: `message_thread` (`source: 'thread_message'`,
    `authority: 'bot'`, background Turn, not re-forwardable) relays instructions
    or context; `forward_to_thread` quotes whole owner inputs with optional
    `note` (never excerpting, preserving `min(forwarder, author)` authority).
    `ask_user` and confirmation cards belong to the initiating worker thread and
    notify `main` via report so `main` surfaces them with a thread link.
  - Deterministic routing dispatches direct thread input, `@thread`, question
    answers and report replies to their target thread. Remaining owner input to
    `main` is routed by `main` using its ContextPack `threads` overview (all
    `needs_you` threads plus most recently active open threads, up to 16
    entries — shared with `BOT_ACTIVE_THREADS_MAX` and shared target enum for
    `forward_to_thread`, `message_thread`, `retitle_thread` and
    `retarget_thread`; each entry holds title, status/reason, opening
    request, latest report summary and current `provider`, trimming summaries
    first under budget). Multi-topic owner messages are forwarded whole with a
    per-thread `note` or paraphrased via `message_thread` (never excerpted).
    Ambiguous messages use `ask_user` (`single_choice` over candidate threads
    plus opening a new thread, with required `recommended` and optional
    `consequence`). Every dispatch replies in `main` with a link to the target
    thread.
- **Owner API and thread actions.**
  - `openThread(botId, { requestId, title, provider? })` idempotently creates an
    `owner` thread without inserting a Turn (defaulting `provider` to the first
    entry in the Bot's effective available enum by user priority order).
    `closeThread(threadId)` applies the ADR-057 D7 disposition (queued Turns
    cancelled; running Turn finishes while new Turns, threads, messages and
    forwards are refused `thread_closed`; running external-effect cards abort
    via `cancelCard` as outcome unknown; pending cards expire; unanswered
    questions close; open `InputBatch` drops with visible refusal;
    `action_result` is recorded without starting a Turn; the thread's session
    moves to the cleanup, so its pin is released and any thread git worktree is
    cleaned up). `main` refuses `closeThread`
    with `main_thread`, active routine threads refuse with `routine_open` and
    non-removed watch threads refuse with `watch_open`. `reopenThread(threadId)`
    restores `open` and restarts the idle clock; the next Turn starts a fresh
    session with `sessionReset: 'reopen'` and a `threadDigest` built from the
    Turns the closed thread retained (its last `contextTurnLimit` ended Turns,
    after any `thread.clear`). The desktop composer stays on a closed thread:
    an owner message runs `thread.reopen` and then `thread.send` as two owner
    commands, while other K8 input to a closed thread stays refused
    `thread_closed`.
    `renameThread(threadId, title)` renames non-`main` threads.
    `markThreadViewed(threadId)` records the ledger sequence compared by
    `ready_for_review`; the view that moves a thread from `ready_for_review` to
    `idle` starts its idle clock, and views of an idle thread never restart it. `forward(ref, { botId, threadId, note?, body? })` quotes
    one message by reference `forwardedFrom { turnId, inputId? }`, deduplicated
    per `(ref, thread)` (forwarding a Bot reply verifies `contentHash` and runs
    at `bot` authority).
  - Split per-root budgets: `open_thread` at most 4 per root
    (`THREAD_OPEN_LIMIT = 4`, `thread_budget_exhausted`), `message_thread` at
    most 8 per root (`THREAD_MESSAGE_LIMIT = 8`,
    `thread_message_budget_exhausted`), `continue_thread` at most 4
    per thread (`THREAD_CONTINUATION_LIMIT = 4`) and 16 per root
    (`ROOT_CONTINUATION_LIMIT = 16`) with a user-adjustable per-root cost and
    duration budget (`BotOptions.rootBudget` / `BotCollaboration.setRootBudget`;
    `RootBudgetPolicy { maxCost?, maxDurationMs? }`; default
    `DEFAULT_ROOT_MAX_DURATION_MS` = 2 h, no cost cap; refusal
    `budget_exhausted`, ADR-0083); `forward_to_thread` is bounded by 4 per
    owner Turn without spending `open_thread` budget; active-thread cap refusal
    uses `bot_active_thread_limit`; unavailable provider refusal uses
    `provider_unavailable`.
  - `react` is offered whenever the Turn's thread has live human (owner `user`,
    non-forwarded) inputs, enumerating up to 16 newest `messageRef`s
    (`REACT_TARGETS_MAX`, excluding cleared turns in external history mode).
    Reactions apply at Turn end into
    `ThreadsState.reactions[reactionMessageKey(ref)]` in insertion order
    (idempotent add, at most 3 per Turn and 8 per message
    `REACTION_MAX_PER_MESSAGE`; refusals `not_reactable`, `invalid_emoji`,
    `reaction_limit`, `thread_closed`), append `[reacted: …]` in
    `ContextPack.history`, and drop with Turn retention.
  - History, `Rejection`, questions and cards are isolated per `(botId, threadId)`;
    an external `history` port reads `{ botId, threadId, turnId }` and rejects
    cross-thread rows; a new `bot` thread's first Turn carries up to 8 recent
    Turns from its opener as `background` (trimmed first).
- **Status and lifecycle.** Pure `threadStatus(thread, facts)` and
  `BotCollaboration.threadStatus(threadId, viewer?, runtime?)` compute
  `resolved` > `needs_you` > `working` > `waiting` > `ready_for_review` > `idle`
  with a structured reason and side-by-side facts (`unread`, `memoryWarning`,
  `sessionReset`, all omitted on `resolved`); status is never stored or cached.
  `needs_you` covers unanswered `ask_user`, pending cards, live tool approvals
  (`{ kind: 'tool_approval', taskId, approvalId }` from `pendingApprovalId` on a
  running reader Turn), `blocked` Turns, `provider_exhausted`, and `failed`
  (last ended Turn failed with no later success; owner-cancelled Turns with
  `cancelReason !== 'expired'` return to `idle`). `working` covers running Turns
  and running external-effect cards (`{ kind: 'action', cardId }`). `waiting`
  covers `concurrency_full` (`{ kind: 'concurrency_full', turnId, scope? }`),
  queued Turns and open batches.
  `ready_for_review` applies to non-`main` threads only when
  `endSeq > lastViewedSeq`; **`main` never enters `ready_for_review`** (setting
  `unread: true` only). `idle` covers everything else (including routine next
  run, watch status or `status_note` when no structural reason applies).
  The desktop owner inbox groups unread `ready_for_review` results from
  `owner` and `bot` threads after three days, across all listed
  Bots, independent of the 16-entry model overview. The owner's choice is
  checked against the result's `endSeq` and eligibility at commit. Close
  runs the regular close. Later defers that result for 24 hours. Park
  suppresses reminders, idle expiry and reader-session pinning until a
  new direct owner message or explicit resume. It survives views, including
  Mark all as read, and leaves blockers and approvals visible. These are
  owner commands only. The inbox adds no model Turns or push notifications.
  Only the owner and the Host close a thread. Unparked `owner` and `bot`
  threads in `idle` are closed by the Host 7 days
  (`THREAD_AUTO_CLOSE_MS`) after the later of their last Turn's `endedAt` and
  `Thread.idleFrom` (set by a real reopen, an explicit resume from Park or the view that ends
  `ready_for_review`), applying the D7 disposition and scheduling cleanup via
  `ThreadCleanupIntent`. A thread with no ended Turn, and every `main`,
  `routine` and `watch` thread, never auto-closes.
- **Autonomy, decision cards, IM notifications and Main Bot / Captain.**
  - Default autonomy is direct execution (`auto`): Bot-initiated threads
    run directly, while external write effects follow per-tool
    permissions and confirmation cards (ADR-058). `observe` remains an
    owner-selectable conservative mode where autonomous Bot-initiated actions
    (autonomous `open_thread` and `create_routine`) are
    recorded as Suggested (would-do) rows while
    owner-input-triggered `open_thread` still runs directly.
  - Decision cards (`ask_user.single_choice`) require `recommended` matching an
    option `id` and support optional per-option `consequence` (≤ 200 code
    points).
  - IM channels carry `main` conversation and questions. Group messages are
    unsupported and audited as `group_unsupported`. No per-Turn thread
    notifications are sent; worker progress and conclusions reach IM naturally
    via `main`'s replies to reports. Only when a worker thread enters `needs_you`
    does IM send a single notification with the thread's title, reason and
    in-app link; answers and approvals happen in-app.
  - Main Bot (`mainBot`, `setMainBot`, `set_main_bot`, `requireMain`) retains
    `team_note` on owner-authority `main` Turns.
    On first run, the Host creates **Captain**, the initial Main Bot with a
    general coordinator persona. The user can rename it and define more Bots.
- **Format and versions.** Outcome contract `bot-turn-outcome.v4`. Removing
  direct Main Bot management actions (`create_bot`, `update_bot`, `delete_bot`,
  #3021), SDK group-chat execution (#3048), and cross-Bot delegation (#3049 /
  ADR-0083) sets the K8 ledger to format 11, the hosted example store to version
  10, and the owner switch export to version 6, starting fresh stores without
  migration. See
  [K8 model profiles and provider selection](#k8-model-profiles-and-provider-selection-adr-064)
  for provider selection and quota rules.

## Runtime accounts (ADR-066)

A device can hold several sign-ins of one runtime. Claude Code and Codex
declare `accounts` (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`); every other runtime runs
its single default sign-in.

- A managed account is a configuration directory the daemon owns at
  `<storeDir>/accounts/<runtime>/<id>/home`, listed in
  `<storeDir>/accounts/accounts.json` (version 1) with its label, paused flag
  and identity (email and organization, read from the runtime's own
  `.claude.json` or `auth.json` id token). The default sign-in is the runtime's
  own directory and is not listed. The SDK stores no token.
- `daemon.accounts.signIn` runs the runtime's own login program (`claude auth
  login --claudeai`, `codex login`, `agy acp --login` for agy's default) with the
  account's directory, reports its https link on the runtime's sign-in origins,
  device code and phase, and accepts a pasted code. A new account is recorded
  only after the program exits 0 and its identity differs from every other
  account of the runtime, including the default; otherwise its directory is
  deleted. Removing an account deletes its directory and, for Claude Code on
  macOS, its `Claude Code-credentials-<hash>` keychain items.
- `task.offer` `target.account` (device flag `runtime-accounts`, harness bit
  `accounts`) runs that account's directory. A device declines an account it
  does not hold and never substitutes another sign-in. No `target.account`
  means the default sign-in.
- Quota reads take an account: `accountUsage({ configDir })`,
  `daemon.accounts.usage(runtime, accountId)` and the `runtimes.usage` control
  method's `accountId`.
- Bot threads (K8): main still picks only the provider. A subscription
  provider's account pool is the default sign-in when it supports subscription
  selection, then each managed account that is not paused
  (`BotRuntimeAccess.accounts`). At a thread's first offer the Host
  picks the pool's least used account (lowest highest-window `usedRatio` among
  accounts that can take work, ties in pool order), records it as
  `Thread.account` (null = default sign-in) and sends it as `target.account`;
  later Turns stay on it while it can take work, else move to the least used
  one. `ThreadSession.account` records where a session ran, so a move starts
  `fresh` with `sessionReset: 'account_changed'` and the thread digest. Quota is
  read hourly per account and quota marks are per (provider, account); an
  account-scope failure marks that account for every subscription model of the
  same runtime. A provider is exhausted only when every account in its pool is.
  An executor Turn that fails with `failure.class === 'quota'` while another
  account of its provider can take work is resubmitted there under intent key
  `<turnId>[:fresh]:account-<n>` (`Turn.accountRetries`); only when none can
  does the Turn fail and the thread show `needs_you (provider_exhausted)`
  (owner decision on #2885). On the Bot's device, main uses its coordinator's
  least used eligible account, with unread subscription accounts last. It
  keeps that account while eligible. The Host reads subscription coordinator
  accounts hourly even if the model is unclassified or disabled for threads.
  On quota failure, main retries the same Turn on the next eligible account
  with its ContextPack and fails when none remain. A new main Turn with no
  eligible account tries the default sign-in (#2932).

## Task-scoped host MCP toolsets

A SaaS task may require one or more host-integrated tools without making the
SaaS an execution or credential authority. The Agent offer names them in its
optional `requiredToolsets` field, 1–17 bounded logical ids. The field is a
gated wire addition: the server and hosted cloud send it only to a device that
advertises `toolset-selection`, and 17 ids also require
`extended-toolset-selection`. They refuse the task before it exists otherwise,
so a daemon that would strip the field never executes the instruction without
its required tools.

### Embedded Host-reserved toolsets

An embedded Host can pass `DaemonConfig.hostReservedToolsets` using
`HostReservedToolsetConfig`. Unlike operator `mcpToolsets`, a Host-reserved
server accepts either a stdio entry (`McpStdioServerConfig` with optional
upstream `env`, `approveTools`, and `taskContext`) or a Streamable HTTP entry
(`McpHttpServerConfig` with `url`, optional `headers`, and optional
`approveTools`). HTTP URLs must use `https://` or loopback `http://` and must
not embed credentials in the URL. The daemon validates and freezes these
definitions at construction, hashes `env` and `headers` into the canonical
server digest without exposing raw values, and enforces that ids and server
names stay disjoint from the user registry at construction and on every reload.
A conflicting reload leaves the current registry and its revision intact.

The 64-toolset configuration cap, `configuredToolsets` discovery, daemon
toolset status and reload results cover only `mcpToolsets`. CLI config files
refuse `hostReservedToolsets` and `readerToolsetDefaults`. An embedded Host
that owns the server names reserved ids explicitly in `requiredToolsets`, or
lists them in `DaemonConfig.readerToolsetDefaults` (each id must exist in
`hostReservedToolsets`) to attach them to ordinary `memory-reader`
offers without adding them to wire `requiredToolsets`. Admission resolves both from the same registry snapshot as user
toolsets, wraps HTTP, `env`-bearing, `approveTools`-mediated, and per-offer
permission-mediated servers behind the per-task `McpLoopbackGateway`, and
records their selected servers in the live task's MCP observation index.

### Toolset definitions

The device operator configures each id in `DaemonConfig.mcpToolsets` as one or
more MCP servers. A local stdio definition accepts `command`, `args`, optional
`approveTools` (exact local Host-approved tool names), and optional
`taskContext: true` (required to request task assertions);
environment variables, headers, remote URLs, tokens, and cookies are not part
of the selectable shape. This does not sanitize arbitrary instruction text;
the host must not put connector secrets there. The daemon validates the registry
into one content-addressed snapshot, resolves every requested id from exactly one
snapshot before claim, and rejects missing ids or colliding server names.
Runtime selection also requires an adapter that advertises `mcpToolsets`; no
semantic fallback to a tool-less runtime exists.
The Host is responsible for credentials its connectors echo in tool replies
in both direct and search exposure.

An embedded Host can also configure a user server as `{ connectionId }`
([ADR-0081](adr/ADR-0081-connected-user-toolsets.md), #2978).
`DaemonConfig.resolveMcpConnection` binds this local reference to the toolset
and server. A changed binding requires a new ID. Missing or revoked connections
cannot be selected. These servers require direct exposure, ordinary tasks and
a loopback gateway. The gateway applies the Host's per-tool authorization and
passes only the task-local endpoint to the adapter. Revocation aborts the
binding's active work. Discovery and wire selection still use toolset IDs.

In search mode, the outer runtime's MCP call timeout bounds the approval
window for high-risk tool calls.

> **Operator note:** Built-in browser (`agent-browser`) and desktop
> (`cua-driver mcp`) MCP servers, exposed as the Host-owned task servers
> `byok-desktop-browser` and `byok-desktop-computer`, are configured by default on Claude Code,
> Codex, agy and Pi behind the isolated `byok-effects-runner` process with
> per-Bot browser profile isolation and Host-owned per-tool permissions (see
> [K8 per-tool permissions, default external tools, and native CLI authentication](#k8-per-tool-permissions-default-external-tools-and-native-cli-authentication-adr-058)
> and [ADR-058](adr/ADR-0058-external-effect-tools.md)). If an operator registers
> an unmanaged external browser MCP server directly outside
> `byok-effects-runner`, the operator remains responsible for detached browser
> daemon lifecycle and profile isolation.

### Search exposure

`McpToolsetConfig.exposure` defaults to `direct`. A qualified ordinary Attempt
can select one or more `search` toolsets and receive one SDK-owned `byoktools`
stdio server. Selected direct toolsets keep their native names and mounting.
If a selected server occupies the hub name, admission declines the search
Attempt before claim. The name remains available in direct-only tasks.

- `tool_search({ query })` freezes the selected search catalog on first use.
  It searches server names, tool names, and descriptions lexically and returns up to five
  `{ server, tool, description, inputSchema }` entries within a 256 KiB budget.
- `call_tool({ server, tool, arguments })` requires the exact server and tool
  from that frozen catalog. It validates the inner arguments and routes the
  call over stdio using the task's workspace and the target server's private
  launch context. The hub checks task liveness before dispatch.
- SDK tool authorization uses the inner identity and arguments. The existing
  `mcp` field on a qualified hub `tool_use` identifies the inner attempt when
  the outer identity, call ID, raw arguments and frozen catalog agree.
  `tool_search` and hub `tool_result` events keep the outer identity. A target
  server receipt establishes execution.

Search is qualified only for the combinations in the
[adapter capabilities](adapter-capabilities.md#mcp-toolset-search) table.
Prepared inputs, native-sessions, durable lanes, and injected adapters require
`direct`.

`command` must be an absolute path. A definition carrying a bare name, a
relative path (`mcp_toolset_command_not_absolute`) or a command starting with
`-` (`mcp_toolset_command_option_like`) is rejected when it enters the registry
— at daemon construction and at every reload — so it never reaches an admission
probe, a claim, or a runtime `start()`. Nothing is resolved, normalized or
looked up on PATH: a bare name is a lookup performed in the child's environment
at spawn time, which would make the registry's content revision identify a
string rather than a program. The rule is global across pi, codex and claude. An
absolute path does not prove which program runs — it says the device named one
file, not that the file is the product it claims to be. The SDK does not attest
it (ADR-037). SDK-reserved helper servers
are unaffected: they are built from `process.execPath` or an asserted-absolute
host executable, never from operator configuration.

Before admitting a toolset task for Pi, the daemon starts each projected server
and reads its own `initialize` + `tools/list` answer (owner decision D5). That
observation — full tool descriptors, the server's self-reported identity and
the negotiated protocol version — is what Pi registers: one tool per observed
tool, with that tool's own schema. A preparation also counts and
fingerprints it. A server that reports a tool name outside the registrable
shape fails the whole observation and the task is declined permanently.

Claude and Codex list their MCP tools themselves, so the daemon does not probe
for them. Claude gets the selected servers in a task-scoped `--mcp-config`;
Codex gets them in the `thread/start` or `thread/resume` config (`mcp_servers`).
A local Host may set `approveTools` on a toolset server to preapprove exact
MCP tools. The registry accepts unique names matching `[A-Za-z0-9_][A-Za-z0-9_-]{0,63}`
and rejects prototype keys (`__proto__`, `prototype`, `constructor`). It rejects
wildcards, server-wide defaults, duplicate names and any Host use of reserved
server names. Omitted and empty lists both add no approval. The sorted list is
part of the canonical definition and registry revision: authorization-only
reloads change identity and invalidate the old definition's observation.

Servers and approvals are copied together from one registry snapshot before
runtime detection and claim. The deeply frozen per-attempt `mcpToolApprovals`
start resource cannot be enlarged by a later `toolsets.reload`; later attempts
read the new definition. `approveTools` takes no part in admission or runtime
selection and adds no declaration or capability to the wire:

- Runtimes declaring native `mcpToolApprovals: true` (Codex) receive
  `mcpToolApprovals` directly for unmediated servers. When the per-task
  `McpLoopbackGateway` mediates a server (listed in `mediatedMcpServers`),
  Codex skips writing native approval grants for that server so the gateway
  lists and authorizes its tools (ADR-058 D1).
- Runtimes declaring `mcpLoopbackGateway: true` without `mcpToolApprovals: true`
  (the other seven bundled adapters: `pi`, `claude`, `agy`, `cursor`, `grok`,
  `opencode`, and `dsh`) mediate direct servers carrying non-empty
  `approveTools` through the per-task `McpLoopbackGateway`: when per-offer Host
  MCP permission mediation is not active, `approveTools` entries become
  `HostMcpToolRule` allows (`decision: 'allow'`) that run without asking (and
  when per-offer mediation is active, the Host supplies `HostMcpToolRule`
  entries per trusted `origin` via `DaemonConfig.resolveOfferOptions`); every
  tool remains listed (apart from tools classified non-read on read-only
  offers), and an unclassified tool asks locally or is refused through
  `onAsk: 'refuse'` on a cloud offer (ADR-058 D1, ADR-065 D4a–D4b).
- Any custom adapter declaring neither ignores `approveTools`.

### Per-task loopback MCP gateway

`startMcpLoopbackGateway` (`packages/client/src/mcp/loopback-gateway.ts`)
provides per-task Streamable HTTP MCP mediation bound exclusively to
`127.0.0.1:0`. Every bundled adapter (`pi`, `claude`, `codex`, `agy`, `cursor`,
`grok`, `opencode`, and `dsh`) declares `mcpLoopbackGateway: true` on
`RuntimeAdapterDescriptor`.

For an ordinary (non-prepared) task on an adapter with `mcpLoopbackGateway: true`,
`TaskRunner` starts a per-task gateway whenever any selected task MCP server is
an `McpHttpServerConfig`, carries non-empty `env`, carries `approveTools`
without native `mcpToolApprovals: true`, or runs under per-offer Host MCP
permission mediation (reader offers, `'tools-off'` coordinator offers,
or `DaemonOfferOptions.mcpToolRules`). Each wrapped server receives a
zero-secret capability URL config `{ type: 'http', url: 'http://127.0.0.1:<port>/mcp/<token>' }`
with a random 256-bit base64url token, replacing the raw server entry before
toolset observation and `adapter.prepare()`.

- **Zero secret exposure.** Upstream stdio `env` and Streamable HTTP `headers`
  stay strictly inside the daemon's gateway process and never enter CLI argv,
  config files, ACP streams, or runtime session stores. `CursorAdapter` also
  enforces `cursorMcpHasCredentials` in `prepare()` and `start()` so raw
  unproxied `env` or `headers` still fail closed.
- **Loopback hardening.** The listener requires a single exact
  `Host: 127.0.0.1:<port>` header and a `/mcp/<token>` path with no `\`,
  refuses `Cookie`, HTTP `upgrade`, and `connect` with `403`, caps request
  bodies at `maxBodyBytes` (`413` on overflow), and returns `404` for unknown
  tokens.
- **Gateway `approveTools` and per-offer `HostMcpToolRule` mediation (ADR-058
  D1, ADR-065 D4a–D4b).** `McpLoopbackGateway` has no `allowedTools` filter: it
  never hides tools outside `approveTools` nor rejects them with JSON-RPC
  `-32602`. Instead, every gateway-mediated server runs through the single
  per-tool Host permission layer (`HostMcpToolRule { server, tool, access?,
  decision? }`), using `DaemonOfferOptions.mcpToolRules` returned for each offer by `DaemonConfig.resolveOfferOptions` when per-offer mediation is
  active, or turning non-empty `approveTools` entries into `decision: 'allow'`
  Host rules when mediating a direct server without per-offer mediation:
  - On gateway-mediated direct servers outside
    `'tools-off'` coordinator mode, `tools/list` lists every upstream tool.
    `decision: 'deny'` denies before dispatch. For controlled
    `readerToolsetDefaults` servers declaring `taskContext: true` that have
    rules registered on that server, undeclared tools deny fail-closed while
    explicit `decision: 'allow'` non-`high-risk` calls pass directly to the
    server so the server (such as `byok-effects-runner`) can enforce its own
    per-Bot site/app grants and request approval through
    `Daemon.requestToolAuthorization(taskId, summary, signal)` without double
    prompting. All other gated MCP calls run `classifyToolCall`: normal-risk
    non-`high-risk` calls with `decision: 'allow'` (including rules derived from
    `approveTools`) or `access: 'read'` (unless `decision: 'ask'`) run without
    asking, and remaining calls — including unclassified tools — ask through
    `task.await_approval` with kind `tool-authorization` (or refuse immediately
    when `onAsk: 'refuse'`).
  - Under `'tools-off'` coordinator offers,
    `tools/list` exposes only tools declared `access: 'read'` and `tools/call`
    denies non-read or high-risk calls before dispatch.
- **Bounded Gemini schema normalization.** For `agy`, `TaskRunner` selects
  `schemaDialect: 'gemini'`, running `normalizeMcpToolSchemaForGemini`
  (`packages/client/src/mcp/schema-normalizer.ts`) on `inputSchema` and
  `outputSchema` to strip `$schema` and rewrite JSON Schema array `type` unions
  into `nullable: true` and `anyOf`. Schemas exceeding
  `MCP_SCHEMA_NORMALIZE_MAX_BYTES` (`16 MiB` UTF-8 JSON) fail with `RangeError`.
- **Revocation and teardown.** `revokeServer(name)` and idempotent `close()`
  mark routes revoked, immediately abort all in-flight upstream connection and
  tool-call signals with `CREDENTIAL_ENDED` (returning `-32000 CREDENTIAL_ENDED`
  to active calls and `403 CREDENTIAL_ENDED` to subsequent HTTP requests), and
  close upstream clients. `TaskRunner` closes the task gateway on completion,
  failure, cancellation, or daemon teardown.
- **Fail-closed admission for custom adapters.** If an offer requires any
  `McpHttpServerConfig` server and the selected adapter lacks
  `mcpLoopbackGateway: true`, the daemon declines the offer before claim
  (`retryable: false`).

On Codex, when the per-task `McpLoopbackGateway` mediates an injected Host
server carrying `approveTools` (listed in `mediatedMcpServers`), the SDK writes
no `enabled_tools` or `tools.<exact-name>.approval_mode` grants for that server;
the gateway lists and authorizes both approved and unclassified tools instead
(ADR-058 D1). Otherwise, `approveTools` is the visible allowlist for each
injected Host server: for both thread start and resume, the SDK writes those
exact names to `enabled_tools` and preapproves them via
`tools.<exact-name>.approval_mode`. SDK helper servers use their own fixed tool
lists. On non-gateway-granted servers, an omitted or empty grant exposes zero
tools on that server, a misspelled name never exposes the intended tool, tool
annotations such as `readOnlyHint` do not expand the list, and unlisted tools
cannot be invoked or opened through an ad hoc approval. The SDK keeps
`approvalPolicy` at `never`, including when native interactions are enabled.

A Codex offer with required toolsets needs CLI 0.48.0 or later. The adapter
declines it before claim if the installed version is older or unreadable.
With direct injection, Codex merges settings for servers sharing a name.
The SDK therefore refuses a collision between an effective user server and an
injected server before thread open even under `inherit`. Unrelated inherited
servers keep their user configuration. Only the local Host definition can
author grants.

### In-process task MCP observation index

An embedded Host holding the `Daemon` instance can call
`readTaskMcpObservations(taskId)` synchronously. An active snapshot contains a
revision starting at zero, a server-to-toolset binding map frozen at admission,
and the entries recorded so far in pump order. Reloading the toolset registry
affects future offers. Bindings include both `direct` and `search` exposure so
the Host can reject a `search` binding immediately for `snapshotRef`. Search
results retain the outer hub identity.

The task pump records adapter-projected `tool_use` and `tool_result` events
with MCP identity from the root agent and a selected direct Host toolset
server. It records them before hub attribution and `spillOversizedEvent`.
An earlier event's pending spill can still hold up the sequential pump. The
index uses the event's UTF-8 JSON size and the current effective
`min(maxInlineEventBytes, 64 KiB)` ceiling. An already spilled, unserializable,
or oversized event contributes metadata with `payloadOmitted: true`.
Otherwise the index stores a detached JSON copy of the input or output.
A `tool_use` with `payloadOmitted: true` still counts as an observed call.
Hosts include it when checking whether a matching call is unique.

Each recorded entry advances the revision by one. An append that would exceed
1,000 entries or 4 MiB of UTF-8 entry JSON clears the buffer and latches
`incomplete`. Any sealing policy (#654) opts the task out of indexing. Unknown,
unactivated, sealed, and previous-run tasks read as `unavailable`. Teardown,
including cancel, terminal selection, pump exit, and daemon stop, clears the
buffer and makes the task `unavailable`, including after overflow.

`waitForTaskMcpObservations(taskId, afterRevision, signal)` resolves immediately
if the index is inactive or has a newer revision. Otherwise it wakes on a new
entry, overflow, or closure. An aborted signal rejects with `signal.reason`,
including on entry. The Host supplies the deadline through its signal.

The index exists only in daemon process memory. Its data has no control-socket
method, observer event, log, journal, or disk projection. The Host can perform a
final index read and its store transaction in one synchronous step. That read
covers only observations the pump has already recorded. A parallel sibling call
can still be pending at the pump when the Host checks whether a match is unique.

### The launch working directory

The runtime and every MCP server it starts use the session cwd: the task
workspace or the Agent home. This is the OAR behavior. Pi's pool starts each
server in the session cwd. Claude and Codex start their servers themselves,
from the configuration the SDK writes. The SDK does not wrap a server in a
launcher.

The admission `tools/list` probe and the reserved helper preflight run before
the session workspace exists. They start in the daemon's own cwd.

`DaemonConfig.mcpLaunchCwd` was removed. `createDaemon` refuses a config that
still has it.

A `bun --compile` binary reads `$cwd/bunfig.toml` and runs its `preload`
entries first. Same-uid code can put such a file in the session cwd. The SDK
does not guard this path. In a YOLO session the agent already has same-uid
write access.

The daemon does not deny loader environment variables. The runtime
environment (`buildRuntimeEnvironment`, #1095) is the user's login-shell
snapshot minus `CLAUDECODE` and the `BYOK_*` control names. Values such as
`NODE_OPTIONS`, `LD_*` and `DYLD_*` reach the child as the user's shell set them.

The SDK does not attest tool or runtime executables. There is no install
record, no implementation identity and no pre-spawn measurement.
`DaemonConfig.toolImplementationAuthority` was removed. `createDaemon` refuses
a config that still has it.

### Pi runtime launch

The Pi runtime starts from the installed SDK package. A launch has a command,
an optional entry script, the real path of the session cwd as process cwd,
the environment, and the credential source. The Pi process starts in the
session cwd, as in OAR. The prepared lane gives Pi only the platform baseline,
the controlled Pi directory names and the provider names.

The keys lane receives the launch through reserved launcher flags:
`--pi-bin`, optional `--pi-entry`, optional `--pi-fixed-args` (the single-file
re-entry prefix, a JSON string array), `--pi-cwd`, `--pi-projection-dir` and
`--pi-config-digest`. Client allocates its empty private projection directory
outside the session cwd. Keys validates path, canonical/non-link shape, owner,
access policy and emptiness before it opens credential custody. POSIX requires
current uid and 0700. Windows requires current token owner SID, a protected
DACL and only current-user, SYSTEM and Administrators Allow ACEs, and rejects
reparse points. These checks prove layout and ownership at check time, not
isolation from another same-uid process. The prepared lane keeps its Pi
auth-store credential source.

Pi's MCP environment is projected once at daemon admission. The projection uses
the shared fixed credential exclusion set and three controlled Pi directory
names. The same object goes to the probe and to config serialization. Pool
configuration requires `mcpEnv`, refuses private and credential names and never
reads Pi's ambient environment. The ordinary lane writes this configuration to
one file, `rpc-launch.json`, in a new 0700 temporary directory. The file is
created 0600 and removed on every start failure and on `close()`. It holds the
inherited environment values of `mcpEnv`, but no provider credential name.

The Node package's private `#byok-pi-runtime-host` maps only to shipped dist JS
and declaration files. It is not a public export. Native Pi evaluation stays
behind an explicit helper dispatch.

A single-file product sets `sdkHelperHost: { mode: 'self-executable' }`. Every
Pi launch then re-enters the product executable as
`<executable> [<entry>] __byok_sdk_helper <pi-rpc|pi-prepared|pi-durable>`, and
the product names its Pi asset root in `DaemonConfig.runtimes.pi.packageDir` or
`PiAdapterOptions.packageDir`, the only source; the SDK gives it to Pi as
`PI_PACKAGE_DIR` (a Bun-compiled executable may keep the assets beside itself).

This is the one supported way to ship official pi in a host download. The
product bundles the SDK root, so official pi from the build machine install is
in its bundle. The helper below refuses a build machine whose installed pi is
not the client pin.
The product does not ship separate SDK helper scripts or a `node_modules` tree,
and the adapter does not resolve an installed pi package. The product build
calls `copyPiRuntimeAssets({ outDir, form })` from `@byok-sdk/client`. The
`form` is `interpreter+bundle` (an interpreter runs the product bundle) or
`compiled-executable` (a Bun-compiled executable). The helper resolves the
installed pi package on the build machine and requires the exact client pin.
It verifies the five pi export resources against their recorded SHA-256 digests
and the SDK todo locale assets against their build manifest. A mismatch, or a
target that is not empty, fails closed. The asset root then holds the pi
`package.json`, the pi themes and export resources at the paths pi uses for the
form, the photon WASM file and the SDK todo locale assets with their license
and provenance files, and the pi-subagents copy described in "Pi subagents". The photon loader of pi reads its WASM file beside the
executable; without it, pi skips image resizing. The asset root is a build
output of the product. The product must not mix asset roots of two pins.
Bundled pi loads the user's own Pi packages and extensions from the user's
agent directory, as the installed pi CLI does; there is no host option to skip
them. Pi supplies its host-provided packages to extensions (the pi
coding-agent, pi-ai, pi-agent-core and pi-tui packages under both scopes, and
`typebox`). In the bundle these are the bundle's own modules:
`runSdkReservedHelperCommand` sets the global `PI_BUNDLED_NODE`, the switch of
pi's own bundled Node build, before it imports the runtime host that
evaluates pi. A product bundle that evaluates pi earlier must define
`PI_BUNDLED_NODE` as `true` at build time. Other extension imports resolve
from the extension's own directory. An extension that fails to load fails the
task.
`detect()` reports `available` with the client pin only when the asset root
holds the SDK asset manifest; otherwise it reports `not-found`, and a launch is
refused with `pi_bundled_assets_unavailable`. The client packaging test builds
interpreter + bundle hosts, run by Bun and by Node, with no `node_modules`, and
runs one pi task against a loopback provider. It also builds a Bun-compiled
host whose asset root is its own directory, with no `packageDir`, and runs
the same task. Each task loads a user Pi package whose TypeScript extension
imports the pi coding-agent package and `typebox`.

The authenticated local control socket accepts an expected-revision
compare-and-swap reload of the complete registry. The CLI host reads
`--config`; the daemon does not accept or read an arbitrary pathname. Identical
content has the same `sha256:` revision across restarts and reloads as a no-op.
Invalid or stale reloads leave the current snapshot unchanged. Already-admitted
tasks keep their sealed MCP projection, while later offers, presence heartbeats,
and the next `conn.hello` read the current logical-id snapshot. Reload receipts
and live status expose only ids, server counts, content revisions, and bounded
lifecycle metadata—never command, argument, environment, header, or credential
bytes.

Lifecycle state is an explicit host observation, not a configuration-derived
guess. A host embedding the daemon may report `installed | unauthorized |
starting | ready | degraded | crashed | incompatible` with a canonical
timestamp and optional bounded version/reason code. With no report, status says
`unobserved`. A report includes the expected definition revision, so an event
from an old connector instance cannot mark a newly reconfigured definition
ready. Same-content reload retains a matching observation, while a changed
definition clears it. The SDK does not probe commands or infer readiness from
executable presence.

All three bundled runtimes advertise `mcpToolsets`. Claude projects the selected
local servers into one task-scoped `--mcp-config`; the user's own Claude MCP
configuration, settings, deny rules and hooks also load. Codex receives them in
the `thread/start` or `thread/resume` config (`mcp_servers`), on top of the
user's `config.toml`. Pi starts them
from its task-scoped server pool. For Claude and Codex the runtime, not the
daemon, owns the resulting MCP subprocess lifetime. Therefore these registry
status primitives are not a long-lived connector supervisor and do not
independently observe a crash or recovery. The
self-hosted coordinator requires a live `toolset-selection` capability before
task creation; a stateless hosted caller must route only to a device it already
knows is capable.

This feature is the injection contract, not a public connector catalogue or
security sandbox. The public SDK does not ship Gmail, LinkedIn, social-media,
or browser connectors and does not own OAuth/cookie acquisition, refresh, or
upstream revocation. A host-owned local credential broker sits on the downstream
side of this seam for OS-backed credential custody, OAuth lifecycle, domain
policy, and metadata redaction; upstream API verification/security assessments
and the subprocess's OS authority remain host deployment responsibilities.

## Host extension seams without a plugin API (#1846)

This section describes the current SDK. [#1846](https://github.com/aimpact-inc/byok-sdk/issues/1846)
deferred a public composition API until another Host needed it.
[ADR-0088](adr/ADR-0088-sdk-capability-extensions.md) reopens composition for
the desktop reference and AiphaBee and sets the direction for an extension
toolkit. The [staged plan](product-direction.zh-CN.md#s7-社区扩展) adds no
shipped API. Today the Host composes its own declarations. The SDK exposes
no general plugin loader, composition function or plugin lifecycle hook.
The skill seam per runtime is in the
[adapter capability document](adapter-capabilities.md#host-provided-skills-by-runtime-1846).

The [vertical plugin and Creator Mode PRD](researches/2026-12-20-vertical-plugin-creator-mode-prd.md) and three
proposals, all under review and none decided, describe a declarative plugin
layer on top of these seams. They are early design for goals that #3161 defers
this quarter and do not change its scope. None of it is scheduled or released:

- The [plugin manifest and Loader proposal](researches/2026-12-20-plugin-manifest-loader-proposal.md)
  defines `byok.plugin.json`, the fail-closed Loader and the Host policy projection.
- The [dev-ui leaf catalog proposal](researches/2026-12-20-dev-ui-leaf-catalog-proposal.md)
  defines the passive components that plugin results can render.
- The [plugin script runner proposal](researches/2026-12-20-plugin-script-runner-proposal.md)
  describes the per-platform checks required before a desktop Host could run
  user-authored MCP scripts in Phase A3.

**Desktop composition today.** The example starts with a product-owned
[`extensions/host.ts`](../examples/desktop-bot-app/extensions/host.ts). Its
[launcher](../examples/desktop-bot-app/src/host/launch.ts) checks built-in
commands before custom argv roles. Only an empty argument list starts the
supervisor. An unclaimed command exits with status 1. A product can provide static composition
fields or a `createExtensions` factory. The reference product supplies its
market-data declaration, stdio role and trusted widget sources together.
A fork can omit all three by exporting an empty object. On startup a
withdrawn selectable product previously observed by this Host is detached
from active Bot choices before new work is scheduled, even when it was
selected manually. Reinstallation does not reselect it. Unrecognized IDs
still go through normal admission. An offer that already requires a
specific toolset cannot substitute another one. See [#3164](https://github.com/aimpact-inc/byok-sdk/issues/3164).

**Extension preview ([#3166](https://github.com/aimpact-inc/byok-sdk/issues/3166)).**
The [offline example](../examples/desktop-bot-app/FORKING.md#try-a-read-only-extension-in-a-disposable-fork)
compares a public extension and operation ID with matching Host facts.
It reports location, protocol, dependencies, credential custody, effect,
recovery, configuration source and independent decisions for a person,
Bot and routine. The dry run cannot install a tool, grant access or confirm
a remote write. The Host checks the caller and target again on each call.

**Plugin manifest ([#3401](https://github.com/aimpact-inc/byok-sdk/issues/3401)).**
`@byok-sdk/protocol/plugin-manifest` exports the `byok.plugin.json` schema,
its types and `parsePluginManifest(raw, { trustDomain })`. The parser checks
that a manifest is plain JSON data within 1 MiB and matches the schema. It
checks that the plugin ID suits the trust domain and that each local ID is
declared once and every reference resolves. Each operation needs a bounded
input schema. A write's read-back declares the write's idempotency key with
the same schema, so it accepts every key the write accepted. It returns the
frozen manifest or at most 64 issues, each with a code and a JSON Pointer.
It reads no files and starts nothing. The design is under review in
[#3392](https://github.com/aimpact-inc/byok-sdk/pull/3392).

**Plugin loader ([#3402](https://github.com/aimpact-inc/byok-sdk/issues/3402)).**
`@byok-sdk/client/plugin-profile` turns approved plugin bundles into one Host
generation. `snapshotPluginBundle` reads a bundle's manifest and the files
the Host uses once, inside the bundle and without following links, and
digests them. Every later step uses those bytes, never the folder again.
`compilePluginProfile` reads no files and starts nothing. It checks, in
order, the snapshot and manifest; the trust domain, engines, the Phase gate,
required and implied capabilities and runtime proof; tool fixtures and A2UI
content; derived keys and conflicts across the Profile; and the person's
approval. Under the Phase A1 policy a stdio toolset is blocked until a
plugin script runner is verified, and a dynamic panel is blocked until
Phase B. An approval carries over while the access a plugin asks for stays
the same, but new bytes open new connections and need a new Host review of
their read operations. `CompositionGenerationPublisher` switches every
participant to a new generation together or keeps the previous one. Running
tasks keep the generation they started on. Revoking a plugin closes its
connections at once, without waiting for a publish, and they never open
again; the next publish removes the plugin's other parts.
The desktop Host installs plugins through this loader; any other Host loads
none until it calls it.

**Plugin Skills (#3403).** Plugin Skills are plain text. A Skill holds only
`SKILL.md` and `.md`, `.txt`, `.csv` or `.json` files, none marked
executable or starting with `#!`, and its frontmatter declares only name,
description and license. A routine requires its own Skills and then the
plugin's defaults, as global IDs, at most 16; the Host's and the plugins'
Skills together stay within 64. The daemon's Skills switch with the
generation in one reload, only after every check passed; a failed reload
keeps the previous Skills.

**Plugin http toolsets (#3404).** On the desktop, a plugin's http toolsets
are user connections named `p-<hash>-<toolset.id>`, where `<hash>` is the
first 8 hex digits of the plugin ID's SHA-256, so the name is one the daemon
grants as an MCP server name. They are keyed by the compiled connection ID.
A Bot gets them only when the plugin's install card chose it: the Host adds
them to each offer of that Bot's Turn from the published generation, and they
cannot be selected on a Bot profile, so revoking, updating or removing the
plugin applies from the next Turn. The Bot sheet lists them read-only. The
Host checks that the server
offers every declared tool, shows the model only the manifest's definitions,
and validates arguments against the declared schema before it forwards a
call. Reads the Host reviewed run as reads; every other plugin tool asks. A
write's read-back uses the write's own connection and idempotency key. A new
approval opens new connections, and revocation ends calls in flight.

**dev-ui cards (#3405).** The desktop app draws dev-ui's passive leaves
(`CodeSample`, `MetricCards`, `StructuredDetails`) as cards, beside the fin-ui
assembly and from one pinned copy of dev-ui's catalog. Plugin results fill
them; they bind no snapshot, so every dev-ui card shows that its data came from
a plugin and never shows a verified badge, and a card that claims verification
is refused. Reports take no dev-ui leaf. The Host checks each leaf against its
own component schema and the cross-field rules; a failed card falls back
alone, and its neighbours and the Inspector stay usable. A fork can drop dev-ui
as it drops fin-ui.

**Desktop plugin lifecycle (#3411).** Settings › Plugins installs a plugin
from a folder through an install card; no bundled plugin ships with the app
yet. The card gives one plain
sentence per consequence (what it reads, when it would run, that it asks
before writing), routine prompts verbatim, and versions, hosts and slots
folded into details; error codes go to logs only. Install approval, Bot
choices and write confirmations are recorded separately. Approval switches to
the approved snapshot as one generation, and a failure keeps the previous
version. An update with nothing new applies without a card; a new host,
secret, write or author key shows the card with only what changed. Turning a
plugin off closes its connections and cancels its calls at once, and the
change is saved before success is reported, so it holds after a restart. A
write with an unknown outcome is reconciled by read-back under the original
connection and target, never resent. Removing a plugin keeps conversations
readable; the person chooses whether to delete its keys and records. A key an
http toolset needs is entered, replaced and removed on the plugin's row
(#3419). It goes to the custody child only, never over the Host bridge, and is
stored for one plugin ID, install source (the Creator lineage, if any),
toolset origin and declared secret, so an update that moves to another origin
asks for it again and a draft of another lineage never reads it. The install
record keeps the names of every key entry it has used, so deleting the
plugin's data removes them all, also when the plugin is off or its files are
damaged; the plugin stays installed when the key store does not confirm it.
Plugin routines stay off until the routine store can change several
routines at once.

**Plugin tool results in the conversation (#3406).** On the desktop, a
plugin tool result that matches a `chat.toolview` binding is drawn as that
plugin's card, under the Turn's status row and before its widgets, once the
Host's GenUI validator accepts
the props at the binding's pointer; otherwise, and after the plugin is
removed, the result shows as text. The Host keeps the newest 256 matched
results in memory only. One plugin GenUI validator, built from the runtime the
conversation renders with, serves the loader, the Creator and the slots.
`workspace.panel` office-editor bindings are skipped with a degraded notice
until the officers editors ship.

**Creator inspect and drafts (#3408, #3409).** The Creator toolset
(`byok_creator`) starts on no Bot. Its inspect server answers from the
definitions the plugin loader enforces; its drafts server writes only a
draft's manifest, `ui/surfaces.a2ui.json`, `skills/**` and
`fixtures/tools/<toolset>/<tool>.json`, under
`$BYOK_HOME/creator-staging/<session>/<local.creator.id>/`, where the session
is a hash of the Turn's Bot and thread. The Host owns the lineage ID, computes
the content and capability digests, and returns loader Stage 1–4 issues as
`{code, pointer, reason}` with credential shapes redacted.

**Creator session preview (#3410).** The Creator's preview server runs a
draft for its own conversation only. The overlay lives in the Host's memory,
keyed by Creator session and plugin ID; no Bot, toolset registry, slot
generation, policy or store sees it. Reads replay the draft's fixtures and are
labelled simulated. A live read needs a grant only the owner can give on a
confirmation card in that conversation: one http toolset, at most 8 named
reads, one host and saved key, and at most 60 minutes. Each call re-checks the
grant and the draft's bytes. Write operations and routines never run. The
preview ends with its grants when the draft's capabilities change, a draft file
changes outside the Creator, it expires, or K8 settles the thread's cleanup,
which also removes the session's staging folder.

**Creator installs and metrics (#3412).** The Creator can only offer a
draft for install (`request_install`), and only a draft that would preview;
the person installs it from Settings › Plugins through the usual install card.
Offers live in the Host's memory and end with the thread. A draft's lineage
owns its plugin ID: a later draft of the same lineage updates it under the
grant carry-over rules, and a draft of another lineage with that ID is
refused. The Host keeps counts-only metrics on the device, in UTC day buckets:
Creator conversations that wrote a draft, conversations whose draft became
previewable, first previews per lineage, first installs per lineage (the
same draft installed again after its removal is not another), first installs
after a preview, and first installs still enabled 7 days later (installed and
turned on, counted on the first install's day). That last count is not a
measure of use: the Host does not count whether the person came back and used
the plugin. The record holds no plugin, file, Bot, thread or person, no text and no
digest; a damaged record is kept and nothing is counted. The owner reads it
through the local `plugins.metrics` bridge method or the problem report; the
remote bridge refuses it.

**Desktop packaging.** The product excludes bundled skills in
[`brand.config.ts`](../examples/desktop-bot-app/brand.config.ts) and lists
private workspace packages and Rust Wasm inputs in the desktop
[packaging configuration](../examples/desktop-bot-app/extensions/packaging.mjs)
as described in [the fork guide](../examples/desktop-bot-app/FORKING.md).
This configuration is reviewed at build time. It grants no task permission.

**Host and device responsibilities.** Toolset IDs in a task identify
requirements. They do not install a CLI, provide credentials or supply a
renderer. A hosted service can request a configured device capability.
The desktop example's embedded bindings stay local. See
[ADR-0088 D6](adr/ADR-0088-sdk-capability-extensions.md#d6-声明授权和执行分开)
for how extensions describe these dependencies.

**Current device configuration.** The Host assembles the initial configuration
before the daemon starts. Runtime adapters stay fixed. User toolsets and
Skills have their own reload operations.

- Runtime adapters: [`createDaemonWithAdapters`](../packages/client/src/daemon/create-daemon.ts)
  takes Host-built `RuntimeAdapter` instances. Use `createRuntimeAdapters`
  to construct bundled adapters. Configure injected adapters directly.
  [`injectedAdapterConfigConflicts`](../packages/client/src/daemon/create-daemon/support.ts)
  rejects `codexSandbox`, `runtimeEnvironment`, `runtimeInstallRoot` and
  `runtimes` in the daemon config on that path.
- MCP toolsets: [client types](../packages/client/src/types.ts) distinguish
  `DaemonConfig.mcpToolsets` (user stdio servers or embedded connection
  references) from `hostReservedToolsets` (embedded Host definitions for
  stdio or Streamable HTTP). Connected user tools follow
  [ADR-0081](adr/ADR-0081-connected-user-toolsets.md).
- Skills: `DaemonConfig.skills` supplies the library. `requiredSkills`
  selects from it on supported offers.
- Approvals: the optional `approveTools` on a user stdio server.
- Tool authorization: `DaemonConfig.toolAuthorization`, the
  `ToolAuthorizationPolicy` of `auto` and `all` with rules (see
  [Tool authorization](#tool-authorization-auto-and-all-1061)).

The capability set a device advertises is derived from those, never authored.
[`computeCapabilities`](../packages/client/src/daemon/create-daemon/support.ts)
advertises `toolset-selection` only when some adapter's
`descriptor.capabilities.mcpToolsets` is `true`.
It advertises `extended-toolset-selection` when toolset projection or remote
input preparation is available.
`conn.hello.configuredToolsets` and the presence `configuredToolsets` read
`toolsetRegistry.snapshot().configuredToolsets` when the message is sent.
[`unmetRequirements`](../packages/client/src/daemon/task-runner/support.ts)
requires an adapter with `mcpToolsets` for offers naming `requiredToolsets`.

**One declaration per toolset.** For a simple Host-managed stdio toolset in
the user registry, the Host can project `{ id, server, mcp, approveTools }`
as follows:

| Field | Projected to |
| --- | --- |
| `id` | the key in `DaemonConfig.mcpToolsets`, and the value a Host puts in an offer's `requiredToolsets` |
| `server` | the server name key inside `McpToolsetConfig.mcpServers` |
| `mcp` | that server's `command` and `args` |
| `approveTools` | that server's `approveTools` |

The desktop product path uses [`ProductReservedToolsetSpec`](../examples/desktop-bot-app/src/host/permissions/types.ts)
and [`productToolsetPolicy`](../examples/desktop-bot-app/src/host/permissions/product-toolsets.ts)
to derive reserved definitions, mandatory IDs, selectable rows, initial
selections and per-tool defaults. [ADR-0065 D4](adr/ADR-0065-desktop-bridge-domains-connect-usage-permissions.md)
separates selection from authorization. Only the reviewed product path
classifies the tools on its declared list as reads. Do not infer read access
from a user tool description or copy product grants to a user connection.

`id` must satisfy [`ToolsetIdSchema`](../packages/protocol/src/messages-common.ts).
`server` is stricter than `id`: it must also be expressible as a runtime MCP
server name (1-64 of `A-Z a-z 0-9 _ -`, not starting with `-`) and must not be
an SDK-reserved name.
`command` must be an absolute path: `mcp_toolset_command_not_absolute` and
`mcp_toolset_command_option_like` are raised when the registry is built or
reloaded, so a relative command name never reaches admission or a runtime
`start()`. For user stdio servers the [registry](../packages/client/src/daemon/toolset-registry.ts)
accepts only `command`, `args`, `approveTools` and `taskContext`.
For K8 Bots, tool execution permissions are governed by the single per-tool
`allow` / `ask` / `deny` policy in Host (see
[K8 per-tool permissions, default external tools, and native CLI authentication](#k8-per-tool-permissions-default-external-tools-and-native-cli-authentication-adr-058)),
while `main` coordinator Turns expose read-only tools only.

A Host can share one toolset declaration across runtimes. On Codex
(`mcpToolApprovals: true`), unmediated injected servers apply `approveTools`
natively to control which tools are exposed, while servers mediated by the
per-task `McpLoopbackGateway` (`mediatedMcpServers`) skip native approval grants
so the gateway lists and authorizes their tools (ADR-058 D1). On the other seven
bundled adapters (`mcpLoopbackGateway: true`), `McpLoopbackGateway` mediates
direct servers carrying non-empty `approveTools` without an `allowedTools`
filter or `-32602` rejections: every tool is listed (apart from tools classified
non-read on read-only offers), `approveTools` entries become Host rules
(`decision: 'allow'`) that run without asking when per-offer `mcpToolRules` are
not supplied, and unclassified tools follow the Host's `onAsk` policy (ADR-058 D1, ADR-065 D4a–D4b). Codex
checks the CLI version during admission for an offer carrying toolsets.

**CLI-backed capabilities.** A CLI exposed as a task MCP tool must speak MCP
over stdio or sit behind a server that does. The offer names the logical
toolset ID. The device owns the server's `command` and `args`. A Host can
also use a vendor CLI internally for a connector operation such as
[saving a report](adr/ADR-0077-desktop-feishu-dingtalk-cli-connectors.md).
That operation needs no new wire field or general shell tool. The existing
[Cloudflare CLI integration](adr/ADR-0058-external-effect-tools.md) has its
own provisioning and Skill contract. The daemon
appends a context path as the last argument only for host toolset servers
that declare `taskContext: true` (see [Task-scoped tool
authority](#task-scoped-tool-authority-byok-task-assertion-v1)).

**Task category is a Host-side rule.** The Host maps its task categories to
`requiredToolsets` before sending an [offer](../packages/protocol/src/messages-task-offer.ts).
The [device](../packages/client/src/daemon/task-runner/mcp-contexts.ts) declines
an unknown ID before claim with `required MCP toolset "<id>" is not configured on this device`.
Sending an additional category from the same Host would provide no
independent evidence for the device to check.

**Configuration reload and `reloadMcpToolsets`.** The Host constructs the
adapter list and reserved toolsets before daemon startup. Users may configure
supported tools through the Host. Changing the user registry does not
install a new adapter or run a general plugin loader.
[`Daemon.reloadMcpToolsets`](../packages/client/src/daemon/create-daemon/operations.ts)
and the control socket's `toolsets.reload` (via
[`byok-agent toolsets reload --config <path>`](../packages/client/src/bin/commands/toolsets.ts))
replace the user registry by expected-revision compare-and-swap. Later offers,
presence heartbeats and the next `conn.hello` read the current IDs. Identical
content keeps the same `sha256:` revision. A stale or invalid reload leaves
the snapshot unchanged. Admitted tasks retain their sealed projections.
[Revoking a connection](adr/ADR-0081-connected-user-toolsets.md) still
terminates use of that binding.

## Durable Agent homes

The additive Agent path makes `AgentRef { agentId, profileRevision }` the
durable execution identity. The embedding host supplies one absolute
`hostStorageRoot`; the client SDK exclusively composes
`<hostStorageRoot>/agents/<agentId>` after validating `agentId` as one bounded
path segment. No host resolver or `workspaceHint` participates in this path.
The filesystem under `hostStorageRoot` must support hard links: each home's
writer lease marker is published by linking a complete temp file onto
`.byok/agent-home.lease`, and a root without hard links fails at its first
acquire with an error that names the directory.

The client validates existing-ancestor and realpath containment, rejects
symlink and cross-Agent collisions, creates missing Agent home, `MEMORY.md`,
and `notes/`, and preserves existing bytes. The canonical Agent home root is
the writer's runtime cwd; a `memory-reader` Attempt runs in
`.byok/runs/<taskId>/` under it. The cwd is sealed with AgentRef,
runtime/session identity and lease in the immutable operation manifest.
`.byok` is the SDK's reserved internal namespace for process-owned home
activity, session-scoped execution leases, exact-match runtime-session
evidence, and reader run directories. All other files are opaque
Agent-owned content: the SDK does not
require a literal `artifacts/` directory or parse/index projects, PDFs, images,
notes, memory, or profile schema.

Agent dispatch requires an explicit device and its durable authenticated
`agent-home-contract` declaration before task creation or mailbox enqueue.
Claim, decline, and every terminal message echo exact AgentRef. Resume requires
exact agentId, profileRevision, sessionRef, runtime and canonical cwd; mismatch
fails closed. A session's ledger is kept at least until its last append
(each Attempt's start and terminal) is `storage.retention.ttlMs['session-ledger']`
old (default 30 days). A writer session stays resumable while its ledger
exists; a reader session also needs its run directory, which reader-run
retention removes after 7 days (below) unless pinned via
`Daemon.pinReaderSessions(agentRef, sessionRefs)`. Once the home is idle, retention
removes an expired ledger. After that, a resume of that session is a
non-retryable decline that says the handoff does not exist on this device,
`agent.content.read` with that sessionRef is denied as `identity-mismatch`,
and `Daemon.publishReliableAgentEgress` for that session fails with the same
does-not-exist error. A filename that can represent either a session ledger
or terminal evidence (for example `custom-task-<hash>.jsonl`) is counted as
terminal evidence but retained until the longer of the two configured TTLs
has elapsed. Cleanup does not parse file contents to disambiguate them; real
terminal evidence with such a name may consequently remain longer. With
`ttlMs['session-ledger']: 0`, every sweep of an idle home removes unambiguous
session ledgers immediately; ambiguous names also require the terminal-evidence
TTL to expire. Within one daemon process, a canonical Agent home runs at most
one writer Attempt and at most `maxConcurrentReaderAttemptsPerAgentHome`
reader Attempts (default 8, `DEFAULT_MAX_CONCURRENT_READER_ATTEMPTS_PER_AGENT_HOME = 8`,
matching K8 `BOT_THREAD_CONCURRENCY = 8`), counted apart, across every lane and every
session. An Agent offer without `homeAccess` is the writer and runs in the
canonical home, which is why the writer limit is fixed at one: a second writer
would co-write `MEMORY.md`, `notes/` and `.git`. In K8, one Bot keeps one home,
one persona, one memory and one writer (`main`, dreaming and persona
projection), while all worker-thread Turns run concurrently as
`homeAccess: 'memory-reader'` and may select different runtimes and models per
thread (ADR-046 D2, ADR-057 D3). An offer with
`homeAccess: 'memory-reader'` runs in its own run directory,
`<home>/.byok/runs/<taskId>/`, so reader cwds never overlap; the home stays an
ancestor of that cwd, so the runtime still loads the persona instruction file.
The Codex adapter adds `project_root_markers=[".byok"]` for a reader, because
Codex otherwise reads `AGENTS.md` only up to a Git root. A device advertises
`agent-home-readers`, and server and cloud refuse a reader offer to a device
without it before task creation. A further offer for a home already at its
limit is declined retryably before adapter preparation, claim, workspace or
process side effects, and its reason carries counts only (K8 bounds concurrent
worker Turns before submission so `agent_home_reader_busy` is never used as a
queue). The slot is
surrendered only when the Attempt is terminal and its runtime session closed;
a failed disposal keeps the home busy. The removed
`maxConcurrentMutableSessionsPerAgentHome` is a construction error.
Underneath those limits, execution leases remain keyed by
`(agentId, sessionRef)`, so a duplicate execution for the same session is busy
regardless of the limit. A reader session handoff binds `homeAccess` and the
run directory: a resume runs in that same `<home>/.byok/runs/<taskId>/`
directory again, and an access-mode mismatch (`AgentSessionHandoffMismatchError`)
or missing run directory (`AgentHomeReaderRunMissingError`) is a non-retryable
decline with `code: 'reader_session_unavailable'` that names the session. While
the daemon enforces exact resume fail-closed, K8 sends K8-visible breakpoints
(`retarget`, `runtime_changed`, `profile_changed`) straight to `fresh`,
resubmits a device-side `reader_session_unavailable` decline once as `fresh`
under `<turnId>:fresh` (`sessionReset: 'resume_failed'`), starts routine
occurrences `fresh`, and supplies `ContextPack.threadDigest` (recent
conclusions and open items; ADR-057 D4). Run directories stay after the
terminal; an embedded Host pins live reader sessions via
`Daemon.pinReaderSessions(agentRef, sessionRefs)` (K8 pins at most
`BOT_ACTIVE_THREADS_MAX = 16` live threads per Bot, strictly below the 32-run
window). Unified startup/periodic retention, under the same base home lease,
skips active and pinned run directories, removes the oldest unpinned directories
beyond 32 per home and those older than 7 days, and keeps any directory whose
reader handoff was updated within 7 days. Unpinned directories (such as after
thread close or 7-day auto-close) return to normal retention and have their
detached resource worktrees reclaimed (`reclaimReleasedReaderWorktrees`). The
session ledgers themselves expire under the `session-ledger` class above, and
`-task-` terminal evidence under `terminal-evidence` (also 30 days by last
append). Each reader terminal carries `agentHomeMemoryChange` (`unchanged`,
`reader-attributed`, `unattributed` when a writer overlapped, or `unmeasured`)
with the changed paths; K8 pairs runtime sandbox isolation with treating
`reader-attributed` as an audit warning (`memoryWarning` + report to `main`)
rather than failing the Turn. A task-free projection still needs the base lease,
so it waits while any reader or writer runs: K8 pauses submitting new
worker-thread Turns while a persona projection is pending so running readers
drain without starving persona updates, the daemon waits for finalizing
(post-terminal, pre-lease-release) executions on that home before calling
`agentHomeManager.project()`, and retryable mailbox redelivery covers active
in-flight executions (`AgentHomeBusyError`). Agent content reads never open `.byok`, so a host cannot read
a reader run directory through `agent.content.read`. A reader returns its
output in the terminal `finalMessage` and `summary`, in a result document, or
as task artifacts; a host on the same machine can also read the run directory
from the local filesystem. The optional host `projection.prepare` hook runs at
every Attempt start under that Attempt's lease. For a reader its `cwd` is the
run directory, and the writer of the home can run at the same time. A
redelivered fresh reader offer reuses its run directory only when the
directory is real, empty, and held by no other active reader; otherwise the
offer gets a retryable decline. The memory fingerprint counts directories
toward its 256-entry bound, opens a file without following a link, reads no
more than the byte bound, and reports `unmeasured` for an entry that is not a
directory, regular file or link. A daemon advertises `agent-home-readers`
whenever it has an Agent home. A lane that runs only durable Pi declines every
reader offer without retry, because durable Pi runs only in the canonical home.
A fresh task is task-keyed
until its runtime creates the durable session, then
the SDK atomically binds the lease to that `sessionRef`. SDK-reserved shared
metadata mutations remain short and serialized per home. Agent-memory hosted
projection is the bounded exception: concurrent closing sessions serialize one
complete open/replay/snapshot/redact/append/replay transaction per home because
its durable outbox is one compare-and-swap authority; its publish wait retains
the existing timeout. Runtime execution stays session-parallel during that
close-time transaction whenever several Attempts of one home close. The
process-owned home activity marker remains until the final session exits, so
relocation and any other operation that requires a
quiescent home still fail closed while an execution is active. A second daemon
process remains excluded by that marker; cross-process session multiplexing is
not provided. Another Agent home remains independent. Crash residue is
reclaimable only by the same stable daemon owner identity.

Agent ids are also portable Windows path segments: reserved device names and
trailing dot/space are rejected before any path or row is created. Hosted
cloud atomically reserves each strict Agent task id once; a duplicate or retry
with the same task id fails closed and cannot append a second mailbox offer or
execute against a terminal attempt. Task-attempt stores never attach or
overwrite AgentRef through lifecycle updates.

Daemon startup materializes and write-probes the canonical Agent root before
advertising `agent-home-contract`. The Agent home is the only durable
workspace owner; Git workspace mode was removed in wire v4.

Profile projection is a separate task-free control. A daemon advertises
`agent-home-projection` only when the host supplied an opaque projection hook.
Cloud admission binds one request to the authenticated tenant, exact device,
exact AgentRef/profile revision, request id, projection hash, and a JSON value
bounded to 64 KiB. The durable desired receipt is written before the exact
device mailbox row; enqueue means `pending`, never “locally synced.” An old
daemon or missing capability is rejected before either fact is allocated.

The client handles `agent.home.projection` before the task runner or hosted
task journal. Before acquiring the canonical Agent-home lease, the daemon calls
`waitForHomeProjectionFinalizations` so any execution on that canonical home
that has already emitted its terminal event finishes closing its session and
releasing the base lease first; if a live non-finalizing execution holds the
home, the wait returns immediately so `agentHomeManager.project()` fails with
`AgentHomeBusyError` and leaves the cursor unacknowledged for redelivery. Under
the canonical Agent-home lease it initializes/preserves
`MEMORY.md` and `notes/`, applies only a higher revision, and fsyncs the SDK
ordering record at `.byok/agent-home-projection.json`. The revision is the
pair `(profileRevision, hostRevision)`, where the optional Host-owned
`hostRevision` is 0 when absent and is written to the record only when the
applied payload carried it. Equal revision/equal hash is idempotent, equal
revision/different hash conflicts, and a lower revision is stale. Only a
dedicated authenticated completion PUT returning an exact durable readback
lets the handler resolve and the mailbox cursor advance. Busy, containment,
hook, fsync, transport, or readback mismatch leaves the cursor at its prior
value and redelivers after reconnect/restart. No fake task, runtime, session,
terminal event, or task journal record is created.

The consumer hook input carries `writeHomeFile(name, body)` (#738). It
atomically replaces one file at the root of the canonical Agent home, under the
same writer lease. `name` is one portable file name. The call checks that it
has no path separator, no `:<>"|?*` and no control character, that it does not
end in a dot or a space, and that it is not a Windows device name. The call
does not check the length. A name that is too long for the file system fails
the write with `ENAMETOOLONG`, and so fails the projection. `.byok`,
`MEMORY.md` and `notes` belong to the SDK, and the call refuses them in any
letter case. The call is valid only while the hook runs. The SDK
waits for every call before it writes the ordering record. A write that fails
also fails the projection, even when the hook catches the error; a refused call
writes nothing. Each call is atomic for its own file only. Several calls
are not one transaction. After a process crash on any platform, each file has
its old bytes or its new bytes. On POSIX, a successful call has flushed the
file and its directory. On Windows, a successful call has flushed the file
only. Node has no Windows directory flush, and the NTFS barrier is not proven
(`B=false`), so the SDK makes no promise for an OS crash or a power loss there:
the ordering record can survive while the new file name is lost. Only a
delivery of the same revision and hash calls the hook again and repairs the
file. A process crash can leave a `<name>.<pid>-<n>.tmp` file in the home.
Before it writes, a call removes each such file of the same name whose process
has ended (signal 0 reports no such process). The temp file of a live process
stays, because it can belong to a running write. The SDK owns file names of
that form, and the call refuses such a `name` in any letter case.

Local Host memory export is a separate, explicitly enabled in-process API.
`DaemonConfig.agentMemoryExport: true` exposes
`daemon.exportAgentMemory(agentRef, { signal })`; without that opt-in the method
is absent. It does not add a control socket command, wire capability, upload,
restore, task, runtime, or projection callback. The daemon need not be started
or paired. The Host owns authorization, destination, encryption, and retention
of the returned raw content; it must never pass this result to the redacted
projection port or log its contents.

Export validates the complete requested AgentRef and holds the existing
canonical-home writer lease through capture and helper shutdown. A competing
writer fails with retryable `AgentHomeBusyError`; no partial snapshot is returned.
If a durable applied profile projection exists, its revision must exactly match
the request. Otherwise the request remains Host-supplied identity metadata:
`requestedAgentRef` is not evidence of the globally current profile revision.
`appliedProfileRevision` is returned only when that local evidence exists. No new
persistent profile binding is invented for an empty or ordinary task-written home.

Task-free initialization preserves the existing home and creates an empty
`MEMORY.md` when absent, without invoking Host projection hooks. Capture uses the
same pinned filesystem and admitted memory-path policy as memory recall/save:
`MEMORY.md` and safe Markdown paths under `notes/`, not arbitrary home files,
`.byok` state, credentials, or opaque unsupported note paths. Linux uses native
pinned descriptors; macOS requires the verified SDK release helper and its
strict volume barriers. Windows x64 requires the verified SDK release helper on
local NTFS; it makes no OS-crash or power-loss claim (see below).
The protocol exports `AGENT_MEMORY_MAX_SNAPSHOT_FILES` (128, including MEMORY.md)
and `AGENT_MEMORY_MAX_SNAPSHOT_BYTES` (1 MiB total UTF-8 content). Existing 256 KiB
per-file and 512 directory-entry bounds still apply. Limit/validation failures
reject the whole operation, never truncate; aggregate file/byte limits use
`AgentMemorySnapshotLimitError`. I/O and invalid files fail closed.

Memory names are the same on every platform. A path segment may not be a
Windows device name (`CON`, `PRN`, `AUX`, `NUL`, `COM0`–`COM9`, `LPT0`–`LPT9`),
with or without an extension, and may not end in `.`. Below `notes`, two names
in one directory may not differ only in ASCII letter case; an existing name
with upper case stays usable while it has no such pair. Recall, save, intents
and observation refuse such a path and a file with more than one hard link.
When two such names already exist, both are refused. Capture leaves all of
these entries out, and they still count toward the 512-entry bound. Capture
always reads `MEMORY.md`, so a `MEMORY.md` with more than one hard link makes
capture fail.

A successful export returns immutable `files` with exact `path`, SHA-256
`revision`, `byteCount`, and UTF-8 `content`, plus `totalBytes` and `snapshotDigest`.
The digest is `sha256:` plus lowercase hexadecimal SHA-256 of the UTF-8 JSON
encoding of `["byok-agent-memory-export.v1", [[path, revision, byteCount], ...]]`.
Paths use ascending ASCII byte order, independent of locale. Content is covered
by each revision; Agent identity and profile metadata are deliberately excluded
so identical memory trees have identical digests. Cancellation is checked before
acquiring, after initialization, between file reads, and before return; it does
not interrupt an in-flight native filesystem call. Helper and lease cleanup run
on success, abort, and error. This API alone makes no cross-device restore claim.

Host-approved memory intents are another task-free control. The Host approves
one exact `replace` or `delete` of one memory file and remains the only approval
authority; the device-local `MEMORY.md` and `notes/**` remain the only memory
content authority. Cloud admits the strict `{ intentId, agentRef }` notice only
for a device whose durable capability snapshot carries `agent-memory-intent.v1`
and that is not revoked, and it keeps no intent receipt. The embedded server exposes
`enqueueAgentMemoryIntentNotice(deviceId, input)` with the same admission and
deduplication rules, binding its own tenant. It adds no Host approval or completion
route. The daemon fetches the
immutable intent over the Host's own device-authenticated transport. It binds
the intent to the notice Agent and to its own enrolled tenant and device
through the recomputed `operationDigest`, and it applies the existing sha256
CAS at most once under the task-free Agent-home lease. The ledger
`.byok/agent-memory-intents-v1.json` makes `applying` durable before the CAS.
The CAS directory fsync is strict. If it fails after the rename, the terminal
is `uncertain`, never `applied`.
The ledger makes the terminal durable before the content-free completion, and makes
`ackedAt` durable after the Host readback matches. Only then does the cursor
advance. A leftover `applying` record is reported `uncertain` and never
re-executed. Busy, fetch, readback, identity or I/O failures leave the cursor
in place. The capability is advertised only on a backend whose ledger write
provably includes a directory barrier. Linux uses its native descriptor backend.
macOS uses the SDK release helper on a volume that accepts strict `F_FULLFSYNC`.
Windows does not advertise: its helper backend has no strict ledger barrier
(see below). The macOS helper uses `F_FULLFSYNC` for temporary
files and pinned parent directories. It never falls back to ordinary `fsync`.
Before advertising, the daemon opens the helper on the actual home volume.
Each helper open syncs the home directory chain on that volume before a CAS.
The macOS helper admits an Agent home only on a local volume. After the
same-file checks, each open reads the `fstatfs` flags of the pinned root
handle, not the path. A volume without `MNT_LOCAL`, for example an SMB, NFS or
AFP mount, fails the open with `unsafe_root` before any chain barrier. A failed
query also fails the open. On a remote mount, `F_FULLFSYNC` and rename
durability depend on the server. On such a home each memory recall or save,
the hosted projection and the task-free export fail, and the daemon does not
advertise `agent-memory-intent.v1`. Each operation below the root also
requires every directory and file on its path to be on the device of its
parent directory. The helper compares the `lstat` device before it opens the
entry. A mount below the home, for example a network volume over `notes`,
fails that operation with `unsafe_path`, and a walk that meets one fails as a
whole. The Windows helper refuses a volume mount point because it is a reparse
point. Linux has no volume rule.
Shared home initialization syncs each new directory's parent on POSIX. A retry
repeats the parent barrier for existing entries.

Daemon task memory admission has a local `DaemonConfig.agentMemoryMcp` switch.
Absent or `auto` preserves platform/helper-based admission. `off` omits the SDK
memory MCP and prepared descriptor bindings: ordinary Agent tasks acquire no SDK
memory tools, and prepared `read`/`read-write` selections fail closed while `none`
remains supported. Other required helpers retain their own admission gates.
Invalid values are construction errors. `off` also omits the Agent memory
guidance: a writer instruction gets no memory prefix, and a `memory-reader`
instruction keeps only the line that puts the result in the final reply. Under
`auto` the guidance does not change, also when no memory MCP is admitted (for
example macOS or Windows x64 without the release helper, or Windows arm64): that guidance is the
file-based memory that existed before the memory MCP. This switch does not
change the wire, Agent-home initialization/leases, runtime filesystem
authority, or the explicit hosted projection and memory intent transport
opt-ins. An off switch alone does not resolve native helper assets; configured
projection/intents still require their existing helper and platform proofs. An
explicit `agentMemoryHelperAssetRoot` is always validated at daemon
construction, independent of `off`: an invalid root fails construction, and a
valid root is read and digested once, even when no task opens the helper.

An ordinary Agent writer that gets the memory MCP is sealed `read-write` and its
helper lists `memory_recall` and `memory_save`. A `memory-reader` Attempt is
sealed `read`, and its helper lists only `memory_recall`; a write call is
denied by the sealed capability. The prepared lane keeps the complete listing,
because its launch compares that listing with the sealed descriptor, and its
runtime registers only the selected tools. `Daemon.status().agentMemoryMcp`
reports the effective daemon-level admission: `admitted`, `off`, or
`unavailable` (`auto` without an Agent home or a secure memory filesystem). The
selected adapter must still support MCP toolsets for each task. The value is
in-process only; the hello capabilities, `DaemonEvent` and the control status
do not carry it.

An ordinary Agent offer can select the memory of its one task with the
OPTIONAL `agentMemory: 'none' | 'read' | 'read-write'`, the values of the
prepared offer. Absent keeps the daemon admission above. `none` binds no SDK
memory MCP and adds no memory guidance, so memory alone requires no adapter MCP
support; a `memory-reader` instruction keeps only its final-reply line. `read`
seals the memory MCP `read`, lists only `memory_recall` and uses the read-only
guidance (a `memory-reader` keeps its reader guidance). `read-write` is the
writer default. A `memory-reader` Attempt that selects `read-write` is declined
without retry (`agent_memory_selection_invalid`). `read` or `read-write` on a
daemon whose admission is `off` or `unavailable` is declined without retry
(`agent_memory_unavailable`), as on the prepared lane; the daemon never changes
a selection to `none`, so a Host that wants memory only when it is admitted
sends no `agentMemory`. An ordinary offer can also select `read-if-admitted`:
it runs exactly as `read` when the daemon admits the memory MCP and exactly as
`none` when it does not, for a writer and a `memory-reader`, and it never gets
`agent_memory_unavailable`. This is the read-only choice for a Host that cannot
see the admission. `read-write-if-admitted` is its writing sibling: it runs
exactly as `read-write` when the daemon admits the memory MCP and exactly as
`none` when it does not, and it never gets `agent_memory_unavailable`. A task
that needs memory to be useful selects `read-write` instead, which declines
when memory is not admitted. A `memory-reader` Attempt that selects
`read-write-if-admitted` is declined without retry
(`agent_memory_selection_invalid`), whatever the admission. The daemon reads
its admission once per offer, and the runtime binding uses that answer, so the
two cannot disagree. The terminal does not report which mode ran. Prepared
offers do not accept either `*-if-admitted` value. The offers are strict, so
the field is a gated wire addition: a daemon with an Agent home advertises
`agent-memory-selection`, `agent-memory-read-if-admitted` and
`agent-memory-read-write-if-admitted` whatever its admission, and server and
cloud refuse the field (or a `*-if-admitted` value) to a device without the
matching flag before task creation or mailbox append. The reference server
takes it on `executions.submit` and on `dispatch` with an explicit `agentRef`,
and both refuse `read-write` and `read-write-if-admitted` for a
`memory-reader` before the task exists.
`AGENT_MEMORY_MCP_SERVER_NAME` from `@byok-sdk/client` is the reserved name of
the SDK memory MCP server, so Host tests and diagnostics need no literal name.

A writer Agent offer can also bind its memory writes to the task result with the
OPTIONAL `agentMemoryCommit: 'on-success'`. `task.complete` keeps what the Attempt
did to `MEMORY.md` and `notes/`, including writes from the runtime's own file
tools. Any other end restores those files to how they were at the start of the
Attempt. A task that would leave a home the next copy refuses ends in `task.fail`
and is restored too. The device must advertise `agent-memory-commit-on-success`, and cloud
refuses the field to a device without it. A `memory-reader` Attempt and durable Pi
do not support it. See [the protocol](protocol.md#22-task-free-agent-home-projection).

Host enqueue inputs also accept `agentMemoryCommit: 'on-success-if-advertised'`
(#1506). The shared cloud and embedded-server enqueue path reads the device's
durable capability declaration: it sends `on-success` when
`agent-memory-commit-on-success` is advertised, otherwise it omits the field
and writes retain their ordinary behavior. This option does not require the
commit capability; literal `on-success` still does. The device wire is unchanged.
K4 templates retain the Host option as given. Task offer readback contains the
resolved wire value, and frozen replay accepts either recorded resolution for
the conditional option without reading current capabilities. Every other field
and a literal `on-success` input still compare exactly.

A fresh instruction task whose effective mode is `read` or `read-write`, on a
daemon that admits the memory MCP, carries `MEMORY.md`
([ADR-048](adr/ADR-0048-device-injects-resident-memory.md), #1439), for a writer
and a `memory-reader`. An `auto` daemon without a helper, which runs a writer as
`read-write` with no memory MCP, cannot write memory and so could not repair the
file. That task keeps the reading guidance like a resumed session, carries no
data and does not fail on an over-limit file. A `*-if-admitted` selection that
runs as `none` carries nothing. A resumed session keeps the reading guidance,
and a prepared offer keeps its frozen bytes. Before the
runtime starts, the device reads the file once, at most the limit plus one byte,
as strict UTF-8, and puts it after the guidance and before the instruction, as
one line: `Agent memory (data): ` and a JSON object with `path`, `revision`,
`byteCount` and `content`. The line is the same while the file is. It goes into
the first user message, never the system prompt, after blob and sealed
instructions are opened. The task fails without retry and without truncation
before the runtime starts when the file is over the limit
(`agent_memory_resident_over_limit: <bytes>/<limit>; to recover, send a write task with agentMemory:"none" and no agentMemoryCommit that brings memory back within its limits`), or when it is missing,
not a regular file or not valid UTF-8, has more than one hard link, or the home
identity changed (`agent_memory_resident_unreadable: <reason>`). These prefixes
are reason text, not wire values. The machine-readable verdict is
`task.fail.failure.class`, one of `AGENT_MEMORY_START_REFUSALS` (#1843):
`agent_memory_resident_over_limit`, `agent_memory_resident_multiple_links`,
`agent_memory_resident_not_regular_file` and `agent_memory_resident_not_utf8`
for `MEMORY.md`; `agent_memory_snapshot_over_file_limit`,
`agent_memory_snapshot_over_byte_limit` and `agent_memory_snapshot_refused`
(any other non-retryable refusal) for the start copy of a task with
`agentMemoryCommit`. A missing file, a changed home identity and an I/O failure
stay `unknown`. A task that seals its output sends `unknown` for every one of
them: its reason is sealed, and the class would show the memory state that the
reason hides (sealing `memory-projection` requires `task-output`). A
`MEMORY.md` that is already not a regular file when the offer arrives is
declined before claim with reason text and no code; the class appears only when
the file changes after that check. A write task cannot repair a file that is
not a regular file.

Every writer Attempt keeps that read in memory as its start copy when the file
was valid. When the Attempt ends, the runtime has stopped and `MEMORY.md` is a
regular file over the limit, the device swaps it back to the start copy with
one compare-and-swap, before the task-close snapshot and the lease release, and
audits the task, the size it found and the revision it restored, without the
content. `notes/` stay as they are, and the terminal still reports the size the
Attempt wrote. A reader never restores, because it runs beside a writer. Nothing
is restored without a start copy or without the memory filesystem (a native
Linux descriptor backend or the release helper). A failed compare-and-swap is
audited and not retried, and a crash before the restore loses the copy. On a
daemon that carries the file, the next fresh task then fails until a Host intent
or a write task with `agentMemory: 'none'` repairs it. The compare hashes raw
bytes, with no size limit and no UTF-8 requirement, so the restore handles a file
of any size, on both backends. See
[protocol.md §2.2](protocol.md#22-task-free-agent-home-projection) for the repair
after a crash.

The client release carries the Rust Agent memory helper for Darwin arm64 and
x64 and Windows x64. The SDK resolves its own path and checks the build
manifest before each helper open. The private stdio protocol is version 4.
The helper version identifies the executable and is checked during open.
An ordinary SDK build needs only the JavaScript toolchain.

Native release builds use the Rust toolchain and checksummed lockfile in
`packages/client/native/agent-memory-fs/`. Each target is built on its own
platform with `cargo build --locked --release --target <triple>` and
`--remap-path-prefix`. Independent builds from different absolute paths must
produce identical bytes. Release CI supplies the three verified binaries and
their build receipts from one workflow. A source release sets
`BYOK_AGENT_MEMORY_HELPER_INPUT` to an absolute directory containing those
three verified target inputs, then runs `bun run build:release`. That command
checks the inputs against the generated pin and stages the same binaries and
manifest in the client package. After changing native sources, maintainers
project the pin from a complete verified input set with
`node packages/client/scripts/check-agent-memory-helper-build.mjs --write-pin`.
See the [Rust helper decision](adr/ADR-0067-agent-memory-filesystem-helper-rust.md).
Single-file products copy these SDK-owned release assets at build time using
`copyAgentMemoryHelperAssets({ outDir })` from `@byok-sdk/client`. The destination
must be new or empty; copying verifies both target binaries and their manifest
and never overwrites existing files. Ship that directory with the product and
set `DaemonConfig.agentMemoryHelperAssetRoot` to its absolute installed path
only on macOS (Darwin arm64/x64) and Windows x64; omit it on Linux and Windows
arm64. A configured
root on other platforms is rejected. Failed copies remove files created by the
call and preserve any pre-existing empty destination directory.
An explicit invalid root fails daemon construction even without a configured
memory projection or intent feed. Resolution and every helper open verify the
manifest metadata, source digest and both target digests against the committed
release identity compiled into the SDK, and the binary against that identity's
content digest. Assets must come from the same SDK build as the Host bundle.
Explicit-root missing-file errors direct the Host to deploy the copy API output.
No arbitrary binary path, digest override or
PATH search is admitted. The directory is a deployment integrity boundary, not
a signer authentication mechanism. Omitting the option retains installed SDK
package resolution.

Embedded Hosts can call `resolveAgentMemoryFilesystemHelper(assetRoot?)` from
`@byok-sdk/client/agent-memory` to get the verified helper path for the current
process platform and architecture. Pass that path and any explicit asset root
to `openAgentMemoryFilesystemHelper` to open a filesystem for one Agent home.
For a device-sync check, `checkAgentMemoryHome(home, { scope: "resident" })`
uses the device reader and refusal codes for `MEMORY.md` without opening the
helper or walking `notes/`. The default `full` scope also checks the commit
start record and uses the platform's secure filesystem. Both verdicts are
advisory.

Both Darwin helper builds carry ld64 ad-hoc signatures. A product can re-sign
its copy. The `mach-o-content-v1` digest covers the Mach-O header, load commands,
padding and file content. It excludes the `LC_CODE_SIGNATURE` blob and command,
normalizes the header command counts and `__LINKEDIT` file and VM sizes, and
requires the nonempty signature to end at EOF. Wrong architecture, format,
code or manifest fails closed. Signing and trust validation belong to the
product distribution.

The release also has a Windows x64 helper, `win32-x64.exe`. Its
`pe-content-v1` digest covers the PE32+ file except the optional-header
CheckSum, the certificate table directory entry and the certificate table, which
Authenticode signing writes. A certificate table must start on an 8-byte
boundary after the headers and the raw data of every section, and must end the
file. Each certificate must fit in the table. The content is padded with zeros
to 8 bytes, as a signer pads it. The release manifest (version 2) records the
digest algorithm of each entry. The target name, not the manifest, selects the
digest function; the resolver then requires every manifest entry, with its
algorithm, to equal the compiled pin. `copyAgentMemoryHelperAssets({ outDir, platform:
'win32' })` copies the Windows target and the manifest.

On Windows x64 the daemon resolves and opens this helper. It admits memory
recall and save, hosted projection and the task-free export. The helper accepts
an Agent home only on a local NTFS volume. It refuses a remote volume first,
from the handle's device information, so an SMB share whose server reports NTFS
also fails the open with `unsafe_root`; another file system fails the same way.
The platform gate reads the process architecture: x64 Node under emulation on
Windows arm64 runs the x64 helper and is admitted. Each write flushes its own
file and directory, so one file stays atomic under a process crash. Windows
flushes the pinned home chain up to the explicit ancestor during `open`.
The standalone `root-barrier` command is admitted on Darwin. Windows evidence
covers process termination while the OS and storage keep running. The
Windows helper intent backend therefore has `conflictProvesNoRename: true` and
`strictLedgerBarrier: false`, and the daemon does not advertise
`agent-memory-intent.v1` on Windows.

For Windows B, the accepted fault model S covers process crash, OS crash and
power loss. Its proposed support domain is local NTFS on an explicit OS
build with a normal user token and storage that honors full flush requests.
SMB, synced directories and other file systems are excluded. Admission needs
proof that ledger bytes, memory replace/delete results, required metadata,
name changes and new parent directories survive that fault set. The order is
durable applying, CAS, durable memory result, durable terminal, matching Host
complete/readback, durable ackedAt, then cursor advance. A barrier error blocks
the next step. Corrupt ledger recovery must fail closed. A file flush or
visible readback alone does not prove that order. Windows B and
`agent-memory-intent.v1` remain BLOCKED until the proof and recovery
experiments pass. Windows x64 recall and save do not need B. Linux
checks do not complete Q14's Windows requirement. The acceptance contract is
`docs/adr/ADR-0042-windows-ntfs-ledger-barrier.md` sections 3 and 7.
Wire and failure detail: `docs/protocol.md` §2.4.

The daemon publishes the authenticated `conn.hello` capability snapshot as the
first long-poll message; the hosted composition persists that snapshot before
an Agent offer can be enqueued. Runtime-session terminal evidence is normally
fsynced before the exact wire terminal. If the local evidence store remains
unavailable after bounded retries, the daemon reports that audit failure and
still publishes the exact AgentRef terminal so the cloud attempt and Agent
lease cannot remain stuck indefinitely.

Cloud orchestration does not make the runtime cloud-hosted: provider access,
tool execution, runtime-native transcript, credential custody, and opaque
Agent-home contents remain local authorities. Recursive mirroring is never
authorized. The additive Agent egress path consumes one exact, revisioned
`AgentEgressPolicy`. The policy sets transport limits and the content-read
surfaces. Agent events, results and artifacts go to the Host as the runtime
produced them. The SDK does not filter, redact or omit them (owner decision
D4, 2026-10-07, following OAR "nothing gated, nothing dropped"). Latest-value
activity coalesces within one progress batch: every event passes the same
`latest.offer` bounds, each `error` is sent in its place, and the other events
coalesce to their last.

The tenant used by Agent egress and hosted local journaling is not editable
host configuration. Pairing projects the required opaque non-secret tenant
binding already authenticated by the single-use pairing code and registered
cloud device row into the atomic local device enrollment record. Daemon restart
loads that exact projection before constructing tenant-bound egress, content,
acknowledgement or journal state. Renewal preserves it byte-for-byte and changes
only token/expiry; re-pair atomically replaces the complete record. A legacy or
tampered record without a valid binding fails closed and requires re-pairing.
Profile/config fallback, deviceId inference, JWT/access-token parsing and a
second shadow tenant store are forbidden.

Reliable Agent evidence is a different lane and store from latest-value
activity. It is appended and fsynced under the canonical Agent home's `.byok`
namespace before its first send, retains a stable event id and cursor across
daemon restart, and retires only after an exact AgentRef/session/policy/id/
cursor acknowledgement. Positive per-Agent and authenticated-tenant event/
byte quotas fail closed with typed drop facts; no reliable event falls back to
the lossy lane.

Workspace, transcript, and artifact reads are three independent additive
capabilities. A request carries exact AgentRef/profile revision, session,
runtime, cwd, actor, policy revision, relative target, declared MIME and decode
mode. The daemon applies canonical containment, existing-ancestor/realpath,
symlink, sensitive-name, explicit MIME, text and byte limits, durably audits
the decision locally, and uploads allowed bytes through the authenticated blob
channel. The wire receipt contains only identity, decision, hash/size/type and
`BlobRef`, never inline content. Cloud admission and readback preserve that
exact fact; neither the blob nor the receipt becomes a complete local
transcript or shared-history authority. See
[Agent local/cloud projection contract](researches/agent-local-cloud-projection-contract.md)
(superseded in part: [ADR-037](adr/ADR-0037-minimal-guardrails.md) removed its egress sanitizer and
`metadata-status` default projection; where they differ, this spec governs).

The host selects the branded root, authors stable identity plus redacted
profile projection content, and selects an SDK-valid egress/content-read
policy. It does not compose the Agent path, journal path, or runtime-session
path. The hook alone decides whether and how to write a product file such as
`profile.json`; the SDK neither interprets its fields nor defines deletion/UI
sync semantics. Credentials
remain in an OS credential store; only non-secret references/configured state
may be projected. Since wire v4 every offer is an Agent offer, and the Agent
home is the only workspace authority for one; no other directory is a
fallback. Migration is an explicitly enabled one-shot cutover with no dual
read, dual write, or implicit adoption of task workspaces.

See [host local storage](host-local-storage-layout.md) for the responsibility
matrix and downstream Host configuration.

### Fresh Agent egress versus exact resume

The published `0.7.0` strict egress offer exposed a fresh-execution deadlock.
That offer required `sessionRef`, which is valid when a
runtime is resuming an existing session, but a fresh runtime cannot mint its
native session until after `start()`. The client must also reject a missing,
preseeded, or invented handoff. Therefore the fresh path cannot be repaired by
using the task id, reserving a cloud session, or silently converting resume to
fresh; those would create a second session authority.

The authority for each datum is explicit:

| Datum | Authority | Required ordering |
| --- | --- | --- |
| Fresh `sessionRef` | The runtime session actually started by the selected adapter | Runtime mints it after fresh `start()`; no server/client preseed |
| Session handoff | SDK-owned canonical Agent-home `.byok/runtime-sessions/` | SDK records exact AgentRef/profile/runtime/cwd/session and fsyncs it before exposing the session |
| Resume `sessionRef` | Existing exact handoff | A resume offer (`session.mode: 'resume'`) is exact-resume-only; missing/stale/cross-Agent/profile/runtime/cwd evidence fails closed, including a ledger retention removed after `ttlMs['session-ledger']` |
| Egress policy and fresh capability | Host-selected typed policy plus durable device declaration | Cloud/server admit only the exact declared capability; presence is not authority |
| Reliable egress identity | The handoff read by the public publisher | Publisher proves exact AgentRef/task/runtime/cwd/session handoff before durable append/send; cloud receipt and ack do not mint a session |

The repair landed additively under v1 as a separate fresh offer type. Since
wire v4 the two facts are the required `session` of the one `task.offer`:

- `session: { mode: 'fresh' }` carries the strict Agent fields and policy but
  no `sessionRef`; it is gated by the durable `agent-egress-fresh-session`
  capability, so a daemon without it is never sent such an offer.
- `session: { mode: 'resume', sessionRef }` requires an exact resume
  `sessionRef` plus its canonical handoff. There is no fresh fallback for a
  missing or mismatched resume.

The host APIs preserve the same distinction: hosted composition uses
`submitAgentExecution(tenant, input)` (and `submitSealedAgentExecution` for
sealed offers), and the reference server uses `executions.submit(input)`. The
Host persists its complete `AgentExecutionInput` first, including its own
taskId, exact deviceId, explicit runtime, `session` (`{ mode: 'fresh' }`, or
`{ mode: 'resume', sessionRef }` when `homeAccess === 'memory-reader'`), and
terminal projection. Writer offers require `session: { mode: 'fresh' }` on this
lane; Agent writer resume calls (`dispatch({ agentRef, sessionRef })`,
`enqueueAgentOffer`) require the exact session; omitting `sessionRef` is
refused and does not select fresh execution. The wire `session` is required, so
no offer is read as fresh for lack of a reference.

The fresh trace is `claim` → start the runtime without resume arguments → runtime
issues its real session → SDK fsyncs the exact AgentRef/runtime/cwd/session
handoff → `task.started` → reliable egress. `wire execution` state,
`runtime/session` state, durable handoff state, and the latest-value/reliable
egress lanes remain separate state vocabularies; one cannot be inferred from
another. The public reliable publisher requires the exact task and rejects an
invented session even when a caller supplies otherwise plausible identity
fields.

This is an upstream-reopened source candidate after the `0.7.0` deadlock. The
existing `0.7.0` release/registry facts are unchanged; the fresh-session
aligned RC is **not published**. Rollback is limited to reverting/deleting the
isolated source branch. No publish, merge, push, deploy, production migration,
secret change, or Agent-home deletion is part of this contract.

## Local Git task workspaces (removed in wire v4)

Wire v4 removed Git workspace mode and the daemon's task workspace root (#925,
ADR-034). Every offer is an Agent offer and runs in its SDK-owned Agent home, so
no task runs in a `workspaceRoot/<taskId>` directory or a Git checkpoint
workspace. `DaemonConfig.gitWorkspace` and `DaemonConfig.workspaceRoot` are
unknown fields and fail validation; `DaemonOverrides.gitWorkspace` throws a
`TypeError`. The
`byok-agent workspaces` command, the local `git-workspace` daemon event and
audit record, the doctor `workspace` check and the `workspace` retention class
are gone; an older audit log's `git-workspace` lines and `retention-failure`
lines for the `workspace` class are skipped. The daemon no longer
reads or writes `<storeDir>/git-workspaces.json` or the session workspace
mapping. Directories and ledgers an older daemon left behind are not touched;
an operator salvages or deletes them by hand.

## Gate A: device credential custody and strict Agent-only admission

`@byok-sdk/client` has one internal `DeviceCredentialStore` authority for the
complete paired enrollment: authenticated device/tenant/public-key metadata,
access token, expiry, and device private key. It uses macOS Keychain, Windows
Credential Manager, Linux Secret Service, or an explicitly configured private
`0600` JSON file (`deviceCredentials.filePath`, intended for headless Linux;
`openPersonalHost` defaults to `<storageRoot>/host/device-credentials.json` on
Linux when neither `options.deviceCredentials` nor `options.daemon.deviceCredentials`
is supplied). Selecting an OS keyring (explicitly or by default) never falls
back to a file or `@byok-sdk/keys` when the provider is unavailable, fails, or
locks; provider unavailability is typed and fail-closed. On Windows the client calls advapi32 through koffi inside the daemon
process, on a worker thread. Every native credential call joins one FIFO: it
starts only after the previous call really returned, and the wait counts toward
its own 15 s deadline. A call past its deadline has an unknown outcome and is
never replayed. `<storeDir>/device.json` is only a bounded non-secret projection
`{deviceId, tenantId, devicePublicKey}`. A legacy secret-bearing JSON record is
never imported, parsed as a JWT, or dual-read: normal load/start/status reports
`re_pair_required`, and explicit re-pair is the default recovery.

The OS entry is keyed by productId alone, so `device.json` is also the
storeDir's pair-time binding (#1094). Load, start, status, identity and
signer reads require it to name exactly the stored enrollment's
`{deviceId, tenantId, devicePublicKey}`. A missing or different `device.json`
is the typed `DeviceStoreBindingMismatchError` (`device_store_not_bound`;
start halts as `store_not_bound`). Nothing adopts the stored enrollment.
The doctor `restore-enrollment-metadata` action restores the projection when
this store owns the enrollment. To discard another store's enrollment, call
`clearDeviceEnrollment(options, { replaceOtherStore: true })` before pairing
again. To keep both stores enrolled, pair this store under its own productId.
Pairing refuses while the
OS entry holds an enrollment this storeDir's `device.json` does not name. `pair
--replace-other-store` (`Daemon.pair(code, { replaceOtherStore: true })`)
replaces it, with a fresh key, after which the other store reads as not
bound. Unpair from a store that is not bound fails closed and deletes nothing.

A replacement attempt stages its new key and request facts alongside the
current enrollment in that same OS entry. A rejected request, network error
or invalid response preserves both the current authority and the durable
retry key; renewal of the current enrollment preserves the pending attempt.
Only an authenticated successful replacement promotes the new enrollment.
Injected credential backends must preserve these semantics. The existing
2,400-byte encoded bound still applies before any provider write; older
clients fail closed while a replacement attempt is staged.

macOS custody may select an explicit absolute keychain file through
`deviceCredentials.macosKeychainPath`; headless deployments (notably Linux
without a Secret Service session) may instead select an explicit absolute
private `0600` JSON file through `deviceCredentials.filePath` (mutually
exclusive with `macosKeychainPath`). The file stores enrollment, staged pairing
attempts, and E2EE device member entries under `{ version: 1, entries }`,
refuses symlinks, non-regular files, non-owner uid, group/other permissions,
malformed JSON, and paths inside `<hostStorageRoot>/agents/` or
`scratchRoot`, hardens its parent directory to `0700`, and writes atomically
with `0600` + `fsync`. The daemon, cold enrollment reads,
stored proof signer and repair use the same selection. Without either option
the OS default applies. Exit 36 is a typed `DeviceCredentialInteractionRequiredError`,
with no automatic unlock, retry or fallback. Real-OS tests use per-test
temporary keychains, including every child of a crash-recovery scenario.
`DeviceStore` requires an injected custody backend. Embedded daemon composition
may supply one explicitly through `DaemonOverrides.deviceCredentials`, whose
storage and lifetime the caller owns; it cannot also configure OS selection.
Test doubles live exclusively in test support, with no environment-selected
backend in product code. Public enrollment observations remain credential-blind.

The public enrollment boundary is credential-blind: `Daemon.pair()` returns
`{deviceId}`, while the cold read model is exactly `unpaired | paired{deviceId}
| re_pair_required`. `readDeviceEnrollmentIdentity` uses the same
classification and, when paired, returns only the non-secret identity
`{tenantId, deviceId, proofKeyId, proofKeyEpoch, enrollmentRevision}`: the
authenticated pair-time tenant, the device id, the device-proof key the
enrollment key is registered under (the pairing contract registers it as
`identity`/`0`, the cloud device row's `proof_key_id`/`proof_key_epoch`; the
pair response carries neither, so the client projects that contract, held
equal to cloud by a drift test, and a future rotation must carry the epoch
into the local record in the same cut), and `enrollmentRevision =
String(proofKeyEpoch)`. Both reads write nothing. Host device proofs go
through `createStoredDeviceProofSigner({ productId, storeDir, identity,
operations })`: it holds no key material, refuses an operation outside the
host's explicit allowlist before reading the enrollment, re-reads the OS
authority for each signature and refuses (`enrollment_changed`) unless it
still equals `identity`, and signs core's canonical device-proof bytes; errors
are closed codes with no cause. The allowlist scopes one signer instance and is
not a sandbox against code already running as the device account. Auth, store,
record, and the stored-signer internals remain non-exports, and no SDK enrollment
observation returns the access token or a key. Pair writes the deterministic metadata projection before
atomically replacing the complete OS authority; if the authoritative replace
fails, restart repairs the projection from the previous OS record. Renewal
replaces the whole OS entry before changing cache, and a signer reads the
current authority for each signature. Unpair executes under the daemon
owner/stop boundary, clears
the OS authority first, and leaves enrollment observable and fail-closed if
that clearance cannot be confirmed.

Before `clearDeviceEnrollment`, a Host can call `inspectDeviceEnrollmentClear`
with the same options (#2398). The inspection observes published store owner
and reclaim markers and checks whether the OS entry holds another store's
enrollment or staged pairing attempt. It takes no lease and changes no files
or credentials. `ok: true` can occur while the store path gate is held before
an owner marker is published, even if the store mutex has already bound. Treat
the inspection as a point-in-time hint. Clear still acquires the store lease
and checks the binding again under the productId gate before deletion.

`clearDeviceEnrollment` ordinarily refuses to clear another store's OS entry.
With explicit `replaceOtherStore: true` (#2917), it clears the productId's
member entries first, then the credential and any staged attempt, reading each
entry back after deletion. It removes only the supplied store's `device.json`.
Use the same flag for inspection to evaluate that clear. The desktop Host
passes the flag when the user chooses Start fresh after embedded pairing stops
with `store_not_bound`.

Windows service composition has one additional identity invariant. Credential
Manager selects the credential set associated with the calling process token,
and WinSW defaults to `LocalSystem`; an interactive pre-service pair therefore
cannot authorize the service daemon. A host may explicitly set
`DaemonConfig.serviceEnrollment.enabled=true`. An unpaired daemon then holds
the normal single-writer lease and exposes only the existing
HMAC-authenticated local control endpoint. `byok-agent pair` prefers that live
endpoint and invokes exact `enrollment.pair`; the service process redeems and
persists the code under its own OS token, acknowledges only `{deviceId}`, and
then enters normal startup. Default unpaired `start()` still fails closed.
No pairing code or credential is placed in WinSW XML, service argv, config,
logs, or a second file authority.

`byok-agent pair --e2ee <code>.<pv>` also enrolls the device as an E2EE
member (#654 E2d-1, [protocol §2.6](./protocol.md)). The member keys, `pv` and
the member state are three more entries of the same OS credential provider,
cleared at a re-pair and at unpair. A daemon with an injected enrollment
backend refuses an E2EE pairing. What a hosted sealed task protects is in
[Hosted sealed payload](#hosted-sealed-payload-654).
Copy the complete command from the Host's pairing page. A string used once
without `--e2ee` is burned: start a new registration at the Host and do not
retry it (protocol §2.6, device enrollment).

Agent-only admission is the wire itself since v4: the one offer type,
`task.offer`, requires an `agentRef` in every form (resume, fresh, prepared,
sealed), and the runtime-only offers are gone from the protocol. The local runner is the final authority: a daemon
without `DaemonConfig.agentHome` advertises no `agent-home-contract` and
declines every offer before admission, workspace, claim or start. The
`strict-agent-only` flag is removed, and `DaemonConfig.strictAgentOnly`, like
the removed `DaemonConfig.gitWorkspace` and `DaemonConfig.workspaceRoot`, is an
unknown field that fails validation.


## Cloud maintenance contract

`ByokCloud.runMaintenance({ tenant, now, policy, limit })` runs a closed sequence
of ten tenant-first `collectExpired` ports: mailbox, receipts, nonces, pairing
codes, presence, activity, approvals, device assertion replay, quota and
objects, with the `tasks` archive step (below) between mailbox and receipts. Every step has one batch budget, returns removed/expired counts,
released bigint bytes and an eligible-remainder flag, and commits independently.
Failures retain confirmed `committed` counts and `failedRows`; step faults use
`failedRows: 0`. Unknown counts and `more` are omitted. A remainder-probe fault
cannot erase prior committed counts. Observers receive the same report.
An eleventh step sweeps the ephemeral Agent message draft snapshots with
`sweepExpired(now)`. This sweep is global. Its success report has no row or
byte counts because that port returns no counts.
A twelfth step, `proofReceipts`, deletes the receipts of used device-proof
request ids recorded more than `proofReceiptRetentionMs` before `now`. The
deployment sets that value once in `ByokCloudOptions.proofReceiptRetention`
(default 24h); it is not part of the per-tenant policy. Construction refuses a
value below 15 minutes: a receipt recorded at R binds a proof issued no later
than R + 5 min of clock skew, and the verifier refuses that proof after
R + 10 min. Within the retention a `requestId` is single-use. The option is
required (#1120): every composition prunes, and there is no unpruned mode.

The `tasks` step archives terminal tasks (#1120). A task is eligible once its
`archive_after` instant (its terminal instant; for a task that ended before
migration 0032, its last update) is older than `terminalTaskArchiveMs`
(default 90 days, at least the unacked plus dead-letter windows, so no
archived task has a delivery the mailbox could replay). One store transaction
per task replaces every stored body with the redaction tombstone (offer and
terminal receipts, Agent message admission, acked and expired mailbox
bodies), fences an absent terminal receipt, clears the free-text cause and
cancel reason, deletes the ephemeral rows and the task's object references,
and sets `archived_at`. Orphan GC then reclaims the objects. The board item is
removed after the transaction, then `settle` deletes any task rows the store
keeps outside that transaction (the embedded server's in-memory activity and
draft rows, which a rollback could not restore) and records settlement; a task
archived but not yet settled is listed again until it is. Archived tasks leave
the board. The task row and the
tombstoned receipts are the task's identity fence and are never deleted;
only tenant deletion removes them. A replay of a stored body compares equal to
its tombstone and a different body is still a conflict, so every device and
Host answer stays what it was. A claim or `daemon_interrupted` recovery report
needs the offer, which is now a tombstone; the inbound gate answers it from
the retained fence instead: a claimed task's immutable claim snapshot, or for
an unclaimed task the terminal receipt, which only an exact replay of the
recorded recovery matches. An explicitly redacted task, which holds a redaction
receipt, still refuses both. Content reads of an archived task fail with
`task_content_redacted`; status reads stay. The step reports `archived`,
`settled`, `refused` and `more`.

The reference server always schedules one non-overlapping pass every five
minutes with ±20% jitter, defaults to 500 rows/objects per step, and exposes
`maintenance.runNow()` to join an in-flight pass. Shutdown awaits collection
before releasing SQLite. Hosted schedulers invoke the same kernel with their
stored policy. Retention durations are positive bigint milliseconds: acked
mailbox 24h, unacked mailbox 7d, dead letters 30d after expiry, request
receipts 24h, orphan grace 24h and terminal-task archive 90d.
There is no disable value or missing-policy substitution.

Acked mailbox rows may be deleted; unacked rows become dead letters, which stay
queryable for the dead-letter window and are then deleted, except each device's
highest-seq dead letter, kept so `recoverableFrom` never moves back (#1115).
Mailbox quota counts only pending rows. Mailbox collection reports zero released bytes and never touches a
usage counter. The sole receipt classification table protects all 11 SDK
families and unknown keys as identity; the request projection is empty.
Redeemed pairing code rows remain reachable identity fences. Committed reservation rows remain accounting/replay identity; only expired/aborted settled rows are GC candidates. Task identity
fences, egress, truth, memory and profile do not expire; terminal task
content and board items expire through the `tasks` step.
Objects need no references or live reservation and must pass orphan grace;
physical byte deletion and accounted settlement are one protected unit. PG
holds the manifest row through physical deletion, and SQLite commits its SQL
and process-local ledger release without an asynchronous gap.

The old mailbox façade, `collectRetired`, replay `deleteExpired`, public
`expireReservations` and Postgres `runTenant` are removed. The Host owns its
retention policy and passes it to `runMaintenance`. Operator
dead-letter, reconciliation and usage-rebuild APIs remain. Installed
`cleanup_job` rows are historical; no current code writes them. Client artifact
retention retains its own ownership boundary.

## Durable execution recovery

Every daemon journals its tasks durably (#924). The existing tenant-scoped taskId is an immutable execution identity reserved by cloud dispatch. Omitted IDs are minted by cloud; explicit host IDs are idempotency inputs, never permission to reopen or retarget an execution. Delivery retirement survives mailbox retention. Every lifecycle message is bound to the authenticated tenant, exact offered device and, for Agent executions, the exact AgentRef. Retry is an explicit new execution; daemon restart never reruns committed runtime side effects.

On the durable Pi lane, checkpointed continuation is permitted only within one execution while the daemon still holds that execution's home lease (for example a crash of the `byok-pi-durable` child). It never survives a daemon restart as the same execution: the existing `daemon_interrupted` terminal rule applies, and any continuation is an explicit new Host execution with a new taskId. After a terminal that includes `daemon_interrupted`, the next execution MUST NOT resume leftover pending, running, or queued work from prior replica storage: use a fresh per-execution storage file, adjudicate leftovers before opening it, and discard unknown submissions before any `submit` or `resume`. Opening a replica whose last execution is terminal in the journal MUST NOT start the scheduler before the replica is reset. The durable submission `requestId` equals the execution taskId. Tool replay is off by default. Only tools on a frozen read-only allowlist may declare `replay: "safe"`; shell and every tool with write or external effects may not. Two layers: (1) the harness never auto-reruns a committed non-replayable tool call; (2) any model re-issue after an `interrupted` tool result is model behavior and is not covered by this daemon-restart promise. For slice 1, if the child crashes with an in-flight non-replay-safe tool, the execution ends in `task.fail` without `resume`. Slice 1 also sets harness `retry.maxRetries: 0` and `compaction.enabled: false`, which disables normal auto-retry but does not disable checkpoint model-request resends. Owner permits those resends only within the same execution and current lease, with no in-flight tool; usage is reported as ordinary observed usage, including any reported spend of the interrupted attempt, without a prepared charge-once guarantee. The daemon records a durable respawn-intent before relaunch, retains the execution lease through confirmed child disposal, and permits at most two child respawns in slice 1. Only the same taskId and leaseId with no in-flight tool may resume; unknown replica submissions are rejected before scheduling. A daemon restart during respawn still resolves to daemon_interrupted. Retrying produces no intermediate terminal error followed by success; exhausted recovery produces one terminal failure.

A durable pre-claim admission write separates unexecuted offers from possibly executed work. An unacknowledged offer without that commitment awaits authoritative mailbox redelivery, including cancellation suppression. A received offer with a stored authoritative cancellation remains cancelled and produces no interruption terminal. A received offer whose only stored cancellation preceded it in mailbox sequence still awaits redelivery; restart correctness for that offer relies on the server contract that mailbox replay suppresses a cancelled task's offer (Hosted task cancellation authority). A custom Host whose server does not honor that contract is outside this guarantee. Any other acknowledged or committed unfinished execution produces task.fail with reason daemon_interrupted and retryable false. Its original AgentRef, complete canonical terminal bytes and interruption marker commit atomically. A marker alone cannot conceal unfinished work.

Recovery terminal delivery waits when the same execution has an activated durable Agent message without an exact persisted disposition. An explicit local cancellation durably revokes its message in that same outbox before publishing cancellation terminal truth; revoked records are not replayable. This also covers staged drafts cancelled before adapter.start() returns a Session. Startup ownership is retained if revocation fails; cancellation settlement precedes terminal commit and lease release, while late Session disposal still requires its own receipt. Ordinary failure preserves admission recovery for a message already handed to transport. The outbox and journal remain the only durable authorities: restart reconstructs this dependency, retries the original message, and sends the original terminal after accepted, held or refused disposition is durable. Transport errors or mismatched dispositions cannot release the gate. Other executions settle independently; no runtime is rerun and cloud cancellation/admission rules remain unchanged.

Message outbox and reliable spool writers quarantine their mutation channel after
uncertain append or durable-replacement failure. Reopening validates the complete
JSONL framing and syncs recovered bytes before returning usable records; it does
not silently repair partial frames or accept conflicting identities. An exact
fixed-event-id retry reuses its recovered immutable record. Durable cursor saves
and log compactions require the existing platform-native file synchronization
barriers before success is exposed. Windows flushes writable file handles; Node
provides no directory-flush equivalent there.

Required-message sending quotas count unsatisfied drafts and held messages, but
exclude refused or locally revoked terminal evidence. Complete terminal bodies
and receipts remain in the live outbox until explicit operator archival under
its single-writer Agent-home ownership: sync an audit snapshot, then durably
compact the live log. Audit archives are never another recovery input. Finite
disk retention remains an operator responsibility; historical refusal does not
silently delete evidence or consume the active sending budget.

Embedded-host operator entrypoints expose the existing implementation through
`quarantineDeviceOperationalHealth`, `exportDeviceSupportBundle`, and
`archiveAgentTerminalMessages`. Mutating actions require explicit confirmation;
archival additionally requires exact expected device/tenant and an authorized
AgentRef, the stopped device owner lease and the Agent-home writer lease. No
projection hook runs. The Agent ID scopes historical profile revisions without
rewriting their identity. Refused/revoked evidence is archived; held/drafts stay
live. New output paths never overwrite existing evidence. Support bundles are
allowlist-redacted; message archives contain complete sensitive audit bodies.
Closed DeviceOperatorError codes carry no raw OS errors or secrets. Hosts own
supervisor stop/restore and independent readiness verification. The SDK does not
create a remote maintenance channel or automatically replay tasks.

The journal owns one immutable terminal byte record, including pre-claim declines. ConnectionManager uses its existing authenticated POST queue and retries the exact original envelope. Accepted transport disposition is durably recorded as confirmed before local delivery state is retired; an acknowledgement write failure retains the original batch. Every rejected envelope emits a payload-free `outbound-rejected` event and increments `status().outbound` (also control status). A rejected terminal is durably failed with its coarse wire reason in `last_error` before retirement; support bundles report `journal.failedTerminalCount` and live outbound counts. `byok-agent tasks` marks refused terminal rows `delivery=rejected`, preserving the local terminal state even after restart; its rejection record carries a closed `taskState` and no payload. A refused progress batch is counted and reported without marking terminal delivery. Progress and terminal observer events follow successful settlement. Rejection is a delivery fact, separate from operational liveness health. Since wire v3 every answer correlates each envelope with its own outcome, and a rejected outcome carries its reason. Confirmation records delivery acceptance; the cloud's immutable first terminal and cancellation authority remain product truth.

`Daemon.whenTaskSettled(taskId, { signal })` is the per-task awaitable for "terminal settled and runtime released"; a Host uses it instead of combining the five local terminal events (`completed`, `failed`, `cancelled`, a terminal `outbound-rejected`, `execution-record`) with its own close tracking. For a task that produces a local terminal, it resolves `{ terminal, delivery, disposal }` no earlier than the local event of the terminal's first outbound settlement (`delivery` `accepted`, which includes a duplicate, or `rejected`), and only after the task's runtime owner, the active session or startup ownership, reported its first disposal outcome. `disposal` is `failed` exactly when `runtime-disposal-failed` was emitted for the task's runtime (a failed release of an offer-owned scratch emits it with `runtimeId: 'scratch'` but never sets `failed`; the daemon tells the two apart by which owner reported the failure, so a custom harness whose id is `scratch` still sets `failed`), and `none` when this daemon holds no runtime and no disposal receipt for it: a decline, a failure before start, and every task that settled before a restart, because no durable record says a runtime was released. A task the running daemon has not seen is read from the journal; a terminal still pending there waits for its replay. After a restart the result reflects the journal's current truth: a refused terminal that was replaced reads as its replacement (for example `failed`/`accepted`), never the reverse. A task with no journal row that the daemon has not seen offered rejects with `DaemonTaskUnknownError` (`daemon_task_unknown`) without waiting. Before `start()` it rejects as `approve()` does, and an abort rejects with `signal.reason` and leaves the task untouched. `stop()` rejects no pending wait, so a Host whose wait can span `stop()` passes a signal; after `stop()` an unseen id rejects with the closed journal's error. The result reads a per-Daemon registry fed by the outbound settlement site, the runtime owners, durable inbound cancellation and the journal, not public events; no wire message, event kind, event order or table changes.

A received offer with no execution owner resolves `{ terminal: 'cancelled', delivery: 'not-required', disposal: 'none' }` once its authoritative cloud `task.cancel` is journaled, including when recovery left the unacknowledged offer for redelivery and the cloud suppressed it. The durable offer sequence must be strictly below the cancellation sequence. A cancellation preceding its offer retains the ordinary pre-cancel decline; equal sequences or a missing sequence cannot produce the pre-admission settlement. `not-required` means no local terminal envelope or runtime was required; it claims no outbound acceptance. A later wait or redelivered offer for that task id in the same run keeps that result, and the redelivery cannot start a runtime. A never-claimed offer is not final by itself: it may be redelivered. Revocation and replay expiry carry no per-task cancellation authority; a task without a terminal or delivered cancellation can keep waiting, so a wait spanning stop or halt needs an `AbortSignal`.

After a restart, recovery and settlement read the stored cancellation through the required `LocalTaskJournal.readTaskCancellation(taskId, identity, afterSeq)` method (#1955), where `afterSeq` is the stored offer's mailbox sequence. It selects the cancellation with the lowest mailbox sequence strictly above `afterSeq` and returns its original canonical `task.cancel` bytes, stored hash and enrollment identity, or `undefined` when none exists. A journal must validate candidate hashes before filtering by content and reject candidates from another enrollment or with a mismatched hash. SDK code also validates the returned enrollment, bytes/hash, envelope type/task binding and that the cancellation sequence is strictly above the offer sequence. A cancellation at or below the offer sequence preceded the offer and is not returned: after a restart its redelivery keeps the ordinary pre-cancel decline. A received offer with that evidence remains `{ terminal: 'cancelled', delivery: 'not-required', disposal: 'none' }`, even with the cursor past the cancellation, and sends no `task.fail` with `daemon_interrupted`. The SQLite implementation reads existing envelope rows; no table, column or derived task state is added. Custom journal implementations must implement this method.

With the SDK SQLite journal, confirmed-journal retention (`storage.retention.ttlMs['confirmed-journal']`, default 30 days) also removes a received offer with no terminal or recovery marker once a stored `task.cancel` sequenced after it is older than that TTL (#1990): the task row, its envelopes including the cancellation, and their receipts go in one transaction. Under the write lock it rechecks the qualifying `task.cancel`: its hash and enrollment, its decoded task id and sequence (the binding recovery applies, with the sequence equal to its row's), and that it was committed before the caller's cutoff; a mismatch there throws without deleting, and valid but unexpired or replaced evidence returns `false` and is left in place. `pruneConfirmedJournalTask(taskId, cutoff)` applies the same cutoff recheck to a confirmed terminal, and an injected `LocalTaskJournal` need not list cancelled offers but must implement these rechecks for whatever it prunes. Before either SQLite prune branch deletes, it verifies every envelope row of the task under that same write lock: enrollment identity, retained bytes/hash, and decoded task id, with every cancellation also required to bind its exact row sequence (#2054). A withheld row must carry empty bytes and the same enrollment; its original hash cannot be recomputed because the original bytes were deliberately withheld. Any mismatch throws without deleting any task evidence; valid withheld offers with expired confirmed terminals remain prunable. A cancellation at or below the offer sequence never qualifies, so such a received row stays. After removal the daemon holds no local record of the task, and correctness rests on the same server contract as pruned confirmed terminals: the mailbox replays only above the acknowledged cursor, and suppresses a cancelled task's offer through the task record, which is never deleted (Hosted task cancellation authority; retention above). A custom Host whose server does not honor that contract is outside this guarantee. That TTL must exceed 7 days, the cloud's default unacknowledged mailbox window (`mailboxUnackedRetentionMs`; tenant-configured values are not verified here); a shorter configuration is rejected at startup with `LocalStorageConfigError`. Journal opening builds a `(task_id, seq)` envelope index after the format checks; a build failure refuses startup without quarantining the store.

Unknown or invalid executable messages cannot silently advance the mailbox cursor. The observer consumes the protocol offer classifier. The new journal format requires complete terminal bytes: a valid hash-only predecessor is preserved and rejected with an explicit format error, never silently upgraded, quarantined as corruption, or synthesized into replayable evidence.

### Execution receipts, bounded startup and custom harness identity (#158–#167)

Independent offers may progress concurrently. Admission reserves the canonical
Agent home synchronously before asynchronous preparation and converts that
reservation into the existing execution lease. Controls remain ordered per task,
except that a cancel does not wait behind an earlier control of its task
(#2304); startup does not block another Agent or that task's cancel. `startupTimeoutMs`
(default 30 seconds) starts before admission and bounds pure adapter detect/prepare
waits as well as runtime start. AbortSignal is supplied to these pure adapter
operations; late returns cannot claim/start or retain the home reservation. A deadline is not a disposal
receipt: a late Session, failed binding/handoff/outbox activation, or failed
Codex handshake retains an owner and the home lease until `close()` succeeds.
An adapter unable to dispose after failed startup throws
`RuntimeStartupDisposalFailure` with an owned `retryDisposal()` receipt. Expected
ordinary start failures must already have disposed any process they spawned.
Cancel/reject share the bounded soft-interrupt path before mandatory close.

Cursor advancement covers the successful prefix below every received unresolved
sequence, including malformed messages. Successful tails remain remembered until
the cursor write succeeds; replay never depends on a fourth/new message.
Capability-gated `afterSeq` separates volatile reading from durable ACK within
a 4096-sequence window plus one returned page. Head/reconnect resets navigation
to ACK; a full window backs off visibly. Later-page controls can reach slow
offers within this bound. A successful terminal commit retries retained failed
local receipts, including an offer now filtered by cloud cancellation. Hosted
terminal commits preserve the first exact envelope through write failures, reject
current waiters and retry independently of other tasks. Until success, ownership
and `Daemon.status().pendingTerminalCommits` remain observable. Volatile pending
bytes are not durable evidence: a crash during a failed journal write cannot
promise exact-result recovery.

Codex prompts use documented stdin `-` with EOF, including resumed turns. Each
MCP server goes to Codex in the `thread/start` or `thread/resume` config
(`mcp_servers`), as in OAR. Codex starts each server with its allowlisted
environment plus the entry's `env`. Server command/args/env values are absent
from Codex argv and the Codex process environment, and Codex error text passes
a redactor that replaces each `env` value with `[redacted]`. Helpers resolve from the same `dist/bin` for package root, adapters
and official CLI bundles; release pack smoke runs actual MCP calls through all
three installed entries. This preserves per-server values for colliding environment names
without changing Codex auth or user configuration. Raw stdout frames are bounded
at 1 MiB before decoding/parsing; deferred frames total at most 4 MiB and stderr
retention is at most 64 KiB / 20 lines. Legacy artifact reads use the already
validated fd, cancellation and actual-byte accounting: `artifactLimits` defaults
to 16 MiB per file and 64 MiB cumulatively per task. Reads use 64 KiB chunks and
check both initial stat and actual growth; no upload/event is emitted after
cancellation. Strict Agent egress remains its own authority.

Wire v8 introduced one executor inventory and one explicit `harness` lane. A device
announces the executors its scan finds available. Each inventory entry names
the supported selection modes and whether it accepts an explicit effort. The
daemon sends a new hello when the scan changes. The cloud checks explicit
selection against that inventory before reserving the attempt. For `auto`, the
daemon picks an advertised executor that accepts device defaults.

The first claim binds the actual executor to the original offer and the
device's inventory. It records `claimedExecutor.id` once. After claim, a
terminal echoes that identity. Hosts choose the device and the target. The
[wire v9 Host checklist](releases/host-upgrade-0.49.0.md#wire-v9-2780)
covers draining and rebuilding the stores. Wire v9 projects an optional
version policy with an `allow` or `block` state and a required `minimumVersion`
when present.

### Terminal boundary acceptance follow-up (#163 / #167)

A selected pending terminal fences admission before reading the journal task.
The journal may still say `received` after a rolled-back decline transaction;
that does not revoke the first decision. Redelivery retries that decision's
exact bytes and cannot start a runtime. Only a successful commit permits ack.

SDK terminals project the actual admitted adapter identity and the original
AgentRef, including the bounded `terminal_result_too_large` replacement. An
offer's requested harness is not evidence of automatic adapter selection.

Restart reports carry `task.fail.recovery = { kind: 'daemon_interrupted',
offerId }`, `reason: 'daemon_interrupted'`, and `retryable: false`. The cloud
verifies the exact immutable offer receipt, tenant, target device and AgentRef,
plus any explicit runtime/harness selection. Before cloud ownership exists,
this is a local interruption observation: it may report the locally admitted
custom harness but never writes `ownerDeviceId` or `claimedHarnessId`. After
claim, the exact claimed harness comparison still applies. Mutable inventory
cannot reconstruct historical admission. The terminal read model preserves
`recovery`, so the host can distinguish this observation from a cloud claim.
This closes the local-admission/cloud-claim gap without assuming that runtime
side effects did or did not occur before a crash. No automatic re-execution.

## Host exact Agent message disposition readback

Cloud `readTaskAgentMessage(tenant, deviceId, taskId, agentRef)` and embedded
`tasks.agentMessage(taskId, deviceId, agentRef)` discover the one SDK-owned
first-message reservation from a frozen execution binding. Hosts need not have
accepted or received its payload. The result contains the received payload,
server-held context and, when finalized, the exact immutable disposition.
A reservation with no disposition is pending; undefined means no message for
that matching identity, not proof that the execution never started. Wrong
identity reveals no message; malformed persisted payload/binding/receipt throws.
This uses the existing admission row, including after cancel/terminal, without
a new wire field, message store, notification dependency or automatic retry.

The payload is untrusted transmission evidence, not transcript authoring or
product acceptance. Body/hash/byteCount remain sender claims: a consumer may
have refused because those claims were invalid, and readback must preserve that
refusal. The Host validates integrity, frozen context and first-acceptance rules
before any product body write. Neither discovery nor held/refused rewrites a
previously accepted body, clears retained local evidence or proves home release.
`TaskAttemptStore.readTaskAgentMessage` and `TaskAttemptStore.recordFirstOutput`
(#980) are required for memory/Postgres/SQLite and custom compositions on this
breaking train; absent adapters fail validation
instead of silently losing observations.

The Cloud `readAgentMessageDisposition(tenant, deviceId, taskId, payload)` reads
the SDK-owned immutable message decision through a typed public interface. The
lookup binds the full protocol-validated payload and exact tenant/device/task.
It does not infer acceptance from consumer return, task result or cancellation.
Missing and pending admission return undefined; malformed or identity-conflicting
persisted disposition evidence throws. Accepted, held and refused remain distinct.
Exact historical decisions remain readable after task cancellation or terminal.
Hosts do not parse the store's terminalBody representation. This adds no wire
field, release receipt, Conversation storage or automatic execution retry.

The embedded server exposes the same decision as
`tasks.messageDisposition(taskId, deviceId, payload)`, with tenant fixed by the
server composition. It delegates to Cloud and does not maintain another
receipt authority. Fresh and exact-resume execution use the same readback
identity; this API does not convert either execution mode.

For recurring execution reconciliation, Cloud `readDeviceTerminal` and embedded
`tasks.deviceTerminal` return the canonical device terminal envelope plus its
receipt recordedAt. The discriminated envelope preserves decline versus fail
and the original payload. Home-busy `task.decline` carries optional `code`,
a closed enum of `agent_home_writer_busy` and `agent_home_reader_busy` selected
from the rejected Attempt's requested home access. Capacity rejection and
every pre-claim `AgentHomeBusyError` decline carry it; other declines omit it.
Cloud `readTaskResult` and the embedded `TaskResult` (`tasks.get().result`,
`handle.result()`) copy the code verbatim (#496). If the code is absent, these
projections omit it. Hosts classify busy through this code on the cloud result,
the embedded `TaskResult` or the canonical `tasks.deviceTerminal` envelope.
Hosts never parse `reason` for classification. A failed task's runtime
failure class is copied the same way, as `TerminalResult.failure` and
`TaskResult.failure` (#869). The `task.decline.code` field
landed as an additive optional field on wire v2 and is carried unchanged on
wires v3 and v4.
Host cancellation alone returns no device terminal.
A terminal stored under a different task key or with a non-terminal type is an
error. This observation does not prove native Session.close or home release.

Unprepared Agent execution submission uses one public
`AgentExecutionInputSchema` (and `SealedAgentExecutionInputSchema` for sealed
offers) for both Cloud `submitAgentExecution(tenant, input)` /
`submitSealedAgentExecution(tenant, input)` and embedded
`executions.submit(input)`. The Host persists the validated input before
dispatch: taskId, exact deviceId, payload with explicit runtime, AgentRef,
`session` (`{ mode: 'fresh' }`, or `{ mode: 'resume', sessionRef }` when
`homeAccess === 'memory-reader'`), egress policy and terminal projection.
messageEgress is optional; selecting it requires server-held
agentMessageContext and a registered Agent message consumer. Writer `resume`,
`preparation`, and unknown fields are rejected. The input may
carry the existing instruction blob reference; this does not waive Host context
budgets or blob retention. No task identity, target or execution mode is inferred.
Submission returns the existing EnqueuedOffer; recovery reads the same durable
task/offer rather than a process-owned TaskHandle. Resubmitting a taskId whose
offer is already delivered fails with `agent_task_already_exists` and creates no
new execution; the Host recovers through exact `tasks.offer(taskId)` (Cloud
`readTaskOffer(tenant, taskId)`) readback. Delivered means durably enqueued, not
received: a registered device that is offline is enqueued normally.

Submission with messageEgress requires a registered Agent message consumer before
any admission side effect; without one the cloud throws `ByokCloudError`
`agent_message_consumer_missing`. An unavailable consumer after restart blocks that
submission until registration is restored; it does not clear persisted
cancellation or message evidence. A result-document execution without messageEgress
needs neither that consumer nor message context. Context without messageEgress is
rejected. Partial initial admission can recover using exactly the
persisted input, including any selected server-held context. Changed context cannot reuse
the execution identity. This does not authorize a new execution after failure.

### Embedded per-task event feed

Embedded `tasks.events(taskId, { after?, from?, signal? })` hands a Host one
task's state, Agent progress, artifacts and approval requests (with the
`approvalId` that `tasks.approve`/`reject` take), so a submitted task without a
TaskHandle can be followed. It is a read-time projection of three authorities
(#1113): canonical task state and the approval timeline, read the way
`tasks.get` reads them, and the durable activity log that `readActivity`
serves. It adds no wire message, store or Cloud port, and holds no history of
its own. `TaskHandle.events()` reads the same feed without cursors.

- Each read window yields the pending approval request when it is new, the
  state when it changed, then the activity log's entries in revision order:
  each event of a progress batch as an `agent` entry and each plaintext
  artifact as an `artifact` entry. Facts are read before the log, so a
  terminal state is yielded after a log read that follows it, and ends the
  feed. The window order is not a causal order across sources that never
  shared one.
- State is the current fact, coalesced, not a journal of transitions: a reader
  that was not reading while a task moved through several states sees only its
  present state. `ByokServer.events.subscribe()` still announces each
  transition this instance observed.
- Each entry carries an opaque cursor naming what the reader consumed of each
  source: the activity log generation and revision with an offset inside a
  batch, the approval revision and the last state. Resuming inside a progress
  batch yields the rest of that batch. A cursor stays valid across a restart
  over the same storage; with SQLite storage the log, the timeline and task
  state all persist.
- A read starts after `after`; with `from: 'state'`, at the pending request
  and the current state, followed only by activity logged from then on;
  otherwise at the current state followed by all retained activity.
- Activity a reader had not reached when the log dropped it (the 1,000 entry /
  4 MiB bounds, archive) is replaced by one `{ kind: 'error', reason:
  'events_truncated' }` entry whose cursor resumes at the start of what is
  retained. A terminal task stays readable for as long as its activity is
  retained, then reads as its terminal state alone.
- Refusals are thrown by the first `next()`, before any entry: `after` and
  `from` together are a `TypeError`; an unknown task is `task_not_found`; a
  cursor this server did not hand out for this task, including one from the
  pre-#1113 relay, is `TaskEventsUnavailableError` `cursor_unknown`. Terminal
  is judged by the `tasks.get` projection, so an accepted Host cancellation is
  terminal even while the attempt reads `cancel_requested`.
- Readers wait on the stores' task events wake: every committed write of the
  task's state, activity log or approval timeline, retirement and maintenance
  included, wakes them, and they then read the stores. A wake may cause an
  extra read, never an event. A reader no hint reached reads again within the
  wake's five-second fallback. Wakes are in-process; the embedded server has
  one storage owner.
- The embedded server refuses sealed dispatch, so its log holds no sealed
  progress; a sealed entry is refused rather than dropped. A sealed approval
  request moves the state to `AwaitApproval` without an `await_approval`
  entry. Hosted sealed progress stays opaque ciphertext in `readActivity`.
- Authorization is by taskId within the server's one tenant, as for
  `tasks.get`, `approve`, `reject` and `cancel`. The feed carries raw tool input
  and output; the Host authenticates users and redacts before any browser sees
  it, as in the hosted boundary above.

Activity admission does not yet close at a task's terminal, and the log has no
terminal-relative expiry until the lifecycle transactions settle it (#1113 A3);
archive removes it. The hosted `ByokCloud` gains no stream: a hosted Host
reads `readActivity(tenant, taskId, { after })` with the returned cursor,
`readApprovalTimeline`, and `observer.onInboundCommitted`.

Embedded `tasks.attempt(taskId)` returns the same canonical durable TaskAttempt
as Cloud `readTaskAttempt(tenant, taskId)`, including the independent cancellation
record. `tasks.get` remains a product snapshot with cancellation precedence and
must not be used to reconstruct that record. Missing attempts return undefined;
store read failures propagate. An attempt, including its cancellation or terminal
status, is not evidence of mailbox delivery or physical Agent-home release.


### Explicit internal result projection under Agent egress

A strict fresh Agent task selects `terminalProjection: { mode: 'result-document', contract, schema }` for a structured internal outcome, or `{mode:'none'}` when none is required. User-facing `messageEgress` is independent. The Host freezes the schema in the offer; SDK validates its restricted JSON Schema 2020-12 subset at Host submission and daemon admission. Schemas are at most 32 KiB (`RESULT_SCHEMA_MAX_BYTES`) and outcomes at most 128 KiB (`RESULT_OUTCOME_MAX_BYTES`, owner decision, #2712). The allowed keywords and rejection rules are in [PRD §8.3](researches/2026-10-13_bot-platform-prd.md#83-k7结构化-outcome-通道).

The SDK-reserved `byokagentresult` MCP server advertises exactly one `submit_result` tool, with the offer's schema verbatim as its `inputSchema`. An authenticated task context binds it to one execution. The daemon validates the arguments and fsyncs the canonical outcome under the Agent home's `.byok/results/` before returning a staged receipt. Invalid arguments store nothing and return bounded issues for correction. Repeating the same outcome returns the same receipt; a different outcome for the same execution is refused. A staged receipt does not mean execution success.

Only successful runtime completion produces `task.complete.document`: the staged outcome, or the empty outcome `{}` when nothing was staged, the Agent never called `submit_result`, and the frozen schema admits `{}` (a Bot Turn that only replied dispatches nothing; #2786). The terminal is journaled before publication and recovery replays only those durable terminal bytes. Successful completion without `submit_result` fails non-retryably as `result_not_submitted` only when the schema does not admit `{}` or a `submit_result` call staged nothing (rejected, or failed before the store wrote it) and was not retried successfully. Failure, cancellation and interruption carry no document; staged outcomes remain local audit records. Only the same live task reads a record, and that task holds the home's execution lease, so retention removes records only while the home is idle: those at least 7 days old by default (`storage.retention.ttlMs['agent-result']`, minimum 0) and then the oldest beyond 256 per home. Malformed records and crashed-stage temps expire the same way. A missing record does not prove there was no valid call. Durable Pi uses the same tool and daemon validator; it no longer creates `{text}` documents. `DaemonConfig.resultDocument`, `ResultDocumentExtractor` and `Session.resultDocument()` are removed; supplying the old config field is an `unknown_field` issue and construction throws `DaemonConfigInvalidError`. Result-document offers require an enrolled Agent home, the reserved helper, an eligible runtime and a durable terminal journal. There is no `result-document` capability negotiation in v3.

On the prepared lane, the preparation request carries the same `terminalProjection` as the offer. Its exact schema and contract are retained in the durable binding, covered by the request digest, and represented by a schema-bound executor identity in `toolManifestDigest`. Admission compares the selection before pinning or claiming. A SummaryJob with `requiredToolsets: []` and `agentMemory:'none'` now counts and launches exactly one tool, `submit_result`; it omits `requiredToolsets` on the offer and needs no user `messageEgress`. The worker verifies the task-bound result helper's schema before constructing the model. The durable record version is 11; no version-10 record is read forward. Records and wire v3 share one drain-then-upgrade cut. Other preparations that select no result still support zero tools.

When `messageEgress.mode: required` and `terminalProjection.mode: result-document`
are combined, a normal runtime `turn_end` with a missing staged result whose
schema admits `{}`, with no rejected `submit_result`, completes with document `{}`.
One with an unreadable result, or any other missing result, still delivers its existing or daemon-authored closing reply through the
usual immutable outbox and exact accepted-disposition gate. The terminal then
fails non-retryably as `result_not_submitted` or `result_unreadable`, without a
document; Hosts must not apply outcome actions. Empty reply text is not invented.
Runtime failure and cancellation retain their existing revocation rules.

Before handing off that reply, the daemon persists the typed result-failure
intent as an execution transition in the existing local journal. This is not a
wire terminal and does not prevent cancellation from winning. On restart, an
existing terminal always wins; otherwise recovery validates the original offer's
required-message/result contract and converts that intent into the ordinary
immutable failure terminal. Pending recovered messages still gate terminal
publication. The intent survives accepted-disposition deletion of the outbox
draft, so a crash after reply acceptance does not rewrite the diagnosis to
`daemon_interrupted`, rerun the runtime, or apply an outcome.

This is an execution/result primitive. Host owns semantic outcome acceptance, SummaryJob coverage/version CAS, budgets and scheduling. See [the K7 migration and release note](releases/k7-wire-v3.md) for the coordinated server/client upgrade and pending-v2 startup fences.

### Fresh Agent execution Host composition requirements

Device-local Hosts can use the embedded wake queue for the one-shot clock;
periodic rules, occurrence dedup and execution settlement remain Host-owned.
User input, routine and Bot triggers use the same executions.submit contract;
the SDK does not own the Host FIFO, generation or periodic rule.

The [Conversation-turn Fresh MVP PRD](researches/2026-09-09_conversation-turn-fresh-mvp-prd.md)
defines the approved Host composition below this SDK product authority. Recurring
fresh and explicit session continuity remain selectable parallel contracts;
failure cannot switch between them. The Host freezes a Conversation's selected continuity at creation and owns transcript, Turn/Execution association, queue settlement, context history and Summary jobs. No SDK Conversation store is added as an authority. When the durable Pi lane is enabled, the device may keep a recoverable replica under SDK-private storeDir (slice 1 uses a per-execution file `<storeDir>/durable-replicas/<agent-binding>/durable-<taskId>.sqlite` outside the tool workspace). The configured replica root MUST be disjoint from canonicalHome after pathname validation; overlap is rejected before spawn. AgentRef/taskId/leaseId bind storage, and the canonical runtime cwd and sealed manifest remain unchanged. The replica is never authoritative for transcript, context or settlement, and may be deleted without product data loss; deletion only removes in-process recovery. No protocol message exposes replica contents except the explicitly selected result document of the current execution. Every new execution resets the root from Host-supplied context and uses its own `durable-<taskId>.sqlite`. Before opening storage, journal/current-lease authority adjudicates leftovers; no prior execution pending work is resumed. Recovery of the same execution under the same lease does not append Host context a second time.

An external downstream Host may adopt its own product policies—such as a cap of eight unsettled
user Turns, settled no-reply history policy and same-home internal Summary
ordering—which are Host product choices, not mandatory SDK policies for every embedder.
Summary uses a separate strict fresh task with explicit result-document and no
user messageEgress, followed by its dependent user Execution under the same home
admission limit; on the prepared lane that task freezes exactly the `submit_result` tool. Host coverage/CAS, input/output budgets, tool authorization and
summary quality must be validated separately from the SDK result primitive.

Requirements and local acceptance have separate authorities: the existing
internal SDK-first plan (`plans/plan-20260910-conversation-turn-sdk-first.md`, not tracked in this repository) links the
sole detailed Host Sprint ledger. Public source and packed evidence do not imply
complete ContextPack/Summary, native-runtime, migration or production acceptance.

### Pi credential launcher executable contract

Pi custody consumes the client-decided runtime launch: `--pi-bin`, optional `--pi-entry`, optional `--pi-fixed-args`, `--pi-cwd`, `--pi-projection-dir` and `--pi-config-digest`. Keys validates these fields and the projection directory before it reads credentials. The SDK-owned RPC entry receives explicit session cwd in its configuration. The installed SDK package, or the single-file product through `sdkHelperHost`, supplies the interpreter and entry. Version detection retains its existing timeout and error classification. No shell, argv0 fallback or inference from an executable suffix selects the runtime.

The bundled launcher executable reads the platform OS store with its default storage options. `@byok-sdk/keys` also exports `runPiProviderLauncher(options, { createSecretStore })`, the same launcher with a host-built `SecretStore`, so a host with its own storage options supplies one launcher executable without a second store definition. On Windows the default store calls Credential Manager in process through the installed `koffi`; a packaged Host has no installed module, so it builds the store with `koffi: loadSdkKoffiAsset(nativeAssetRoot)`. Both apply the same exact profile, binding, runtime-entry and custody checks. They open the DB selected by `--profile-db` and derive the provider namespace from that DB. The factory supplies the base credential store. `--secret-service-prefix` carries the effective base prefix for the bundled launcher. Validation-only and keyless launches never call the factory. The provider projection keeps the profile URL convention of the direct clients: for the `anthropic` adapter it projects the keys endpoint `modelApiUrl(base_url, 'messages')` without its `/v1/messages` suffix, because Pi appends that suffix, and it refuses an endpoint without that suffix with `PROVIDER_URL_INVALID`. For `auth_mode: 'none'` the `pi-rpc` projection sets the fixed non-secret `apiKey` `byok-sdk-auth-none`, because Pi refuses a request without a key; the `pi-prepared` and `pi-durable` entries require a launcher-delivered key and refuse a keyless profile with `PROVIDER_PROFILE_INVALID` at admission.

The ordinary `byok-pi-rpc` host launched under `credentialSource: keys-profile` receives its key the same way as the durable worker below (#385): over the launcher's private one-shot JSON IPC channel bound to the config digest, never in its environment, argv or stdio RPC. Its digest-bound launch config (`byok.pi.rpc-launch` version 13) states `credentialSource`, `disableNativeWriteTools`, and internal guard configuration when applicable; under `keys-profile` the host refuses a launch environment that carries a provider key, disconnects IPC before any extension, tool or session exists, and registers the key only in Pi's in-memory runtime credential overlay (`ModelRuntime.setRuntimeApiKey`). Its projection carries the non-secret `apiKey` marker `byok:rpc-ipc`; under `pi-auth-store` the host refuses an IPC channel it was not configured for. Conformance tests require no key in the output of Pi's real built-in bash tool running `env` and none in the host's OS-introspectable initial environment (`ps eww` / `/proc/<pid>/environ`). Pi subagents are unavailable in this lane: a pi-subagents child session opens its own model runtime from the projection, whose `apiKey` is the `byok:rpc-ipc` marker, and never sees the key held in the parent's memory, so the host does not load pi-subagents under `keys-profile`. No `subagent` tool is offered and the marker is never sent as a key. Only `byok-pi-prepared`, which registers MCP tools only, receives the key as `PI_PROVIDER_API_KEY` in its environment.

The durable Pi lane runs in a separate `byok-pi-durable` executable launched through the same credential launcher contract as `byok-pi-prepared`. The credential launcher transfers the provider key over a private, one-shot JSON IPC channel bound to the launch config digest; it MUST NEVER place the key in the durable child's environment, argv, stdio RPC or replica files. The worker consumes it into model/provider memory and disconnects IPC before constructing tools or MCP children. Deleting process.env is not an isolation mechanism. Tool exec MUST force `inheritEnv: false` and an explicit allowlist. Conformance tests require no key in both inherited tool env and the worker's OS-introspectable initial environment (`ps eww` / `/proc/<pid>/environ`). The daemon communicates with it over stdio RPC, does not depend on `@byok-sdk/keys`, and never reads, proxies or forwards credentials. Its environment is rebuilt by the same EnvironmentBuilder allowlist with the `BYOK_*` deny. One child exclusively owns one durable storage; because upstream pi-durable provides no cross-process lock, the child MUST acquire an OS exclusive lock (flock or sidecar lockfile) bound to the current leaseId before opening storage, and MUST fail closed if it cannot. The child exists only while its daemon holds the home's single-writer lease; lease release requires the child's disposal receipt or confirmed process-tree death (wait after KILL).


### Durable Pi lane (experimental, flag-gated)

The durable Pi lane is disabled by default and advertised only as an adapter capability; protocol intersection remains the execution gate. The first slice runs one harness with one root conversation per execution (per-execution replica required). Without an `auto` tool-authorization policy the lane runs YOLO, as every lane does since ADR-037: the `beforeTool` hook admits calls without Host approval and never requests one; a throwing hook blocks the call. Under `auto` (#1061) the hook asks the task's gate as described in Tool authorization. The structured file tools may reach any path except the durable replica store; there is no workspace containment. Bash is best-effort only (reject explicit `BYOK_*` assignments) and is not workspace-bound under YOLO—boundary is env isolation (`inheritEnv: false`) plus process/replica lock. YOLO does not relax replay: slice 1 declares no replay-safe tools; any future read-only allowlist requires a separate reviewed slice, and the environment allowlist still applies. Slice 1 is an unprepared ordinary path: harness `compaction.enabled` is false and `retry.maxRetries` is 0. This disables auto-retry, not checkpoint model-request resends; permitted same-execution recovery reports ordinary observed usage. Prepared-lane guarantees (first-request byte identity with counted artifact, at-most-once scoped fetch, prepared charge-once binding) do not apply. Harness events map onto existing AgentEvent variants using Pi 1.0 names: `run_end`→`turn_end`, `tool_execution_*`→`tool_use`/`tool_result`, `usage_changed`/`message_end`→`usage`, `task_failed`→`error`, result-doc writes→`artifact`; `snapshot` must not be replayed as live progress; unmapped events follow the existing unknown-event rule. The final answer is written to a result document and delivered only through an explicitly selected `terminalProjection: result-document`. Background subagents, wake tasks, memory documents, fork, multi-client steering and remote execution environments are not part of this slice. Recurring schedules remain Host-driven; no SDK runtime component interprets them (see Bot turn outcome fragments and routine time points).

### Official Pi migration security and installation contract (2026-09-25 consolidation)

Prepared wire and durable record were cut to version 7 here; the prepared Agent memory cut supersedes this with version 8 (see the v8 operator precondition above). Each cut is one-shot with no old-token or old-record reads. `prompt` contains exactly the required Host `systemPrompt` string, including an empty string if explicitly supplied. It enters D verbatim. Prepared models receive no Pi default system prompt, local cwd, skills, docs, tool snippets or coding guidelines. Tools are declared only through the observed tools parameter. A record whose `requiredToolsets` is empty is admitted on this lane only when it also counts no Agent memory (`agentMemory: 'none'`), in which case it is a tool-less record (the offer omits `requiredToolsets`; the prepared session launches no native tool). Before 0.24.0 that combination was refused at preparation, admission and launch; only the memory-only shape (`agentMemory` other than `none`) was admitted.

The SDK-owned envelope `byok.pi.prepared-input` is version 4, request format `byok.pi.openai-completions.request`, compilerVersion 4. P(D) is the entire captured body string D, byte for byte, with residual=[]; no serializer classification table or token claim exists. The first request alone is frozen. Tool-result continuations use their current context and the same per-stream retry-off, at-most-once scoped fetch; they never replay the first D. Errata 1 E4.4's accepted continuation risk remains: post-response overflow detection, appended event and alert. Host runtime ruling and C must be reissued after M5, with ruledResidualKeys=[]; the embedding Host must assemble framing and product instructions into the complete systemPrompt.

Prepared child environment is rebuilt through an explicit EnvironmentBuilder allowlist before launch. The six OpenAI constructor variables and undeclared OPENAI_* are not inherited. The final scoped fetch admits only content-type, accept, authorization, Pi user-agent, the measured fixed x-stainless metadata (including timeout), and session-affinity fields bound to the frozen provider session id. OpenAI-Organization, OpenAI-Project and custom headers cause a typed refusal with zero sends. Both AgentSession retry and provider retry are disabled; repeated fetch calls in one stream are refused, including after a transport failure. Redirect following is disabled.

A1'' compile uses only a placeholder key and injected capture-and-throw fetch against the actual baseUrl. The official OpenAI client reads exactly OPENAI_ADMIN_KEY, OPENAI_ORG_ID, OPENAI_PROJECT_ID, OPENAI_WEBHOOK_SECRET, OPENAI_LOG and OPENAI_CUSTOM_HEADERS. The approved purity contract is D independence plus this exact read set, not zero reads; an upgrade changing the set requires a fresh ruling. Poisoning these variables must leave D unchanged. OPENAI_LOG may cause a local request log during compile: the device owner deliberately enabled this debug setting; the accepted side effect remains local, does not change D and is not sent externally. No global env or transport monkey-patch is permitted.

Client direct Pi dependencies are exactly coding-agent, pi-ai, pi-agent-core, pi-durable and chord at 1.9.1 (exact pins; upstream commit `85d8aa1104042064da11f68c1f77cbd931dbb769`, closureDigest `f343172863bdccbbb6dc4d3a9e2285163b3286154f4b7fd43408b065fe831a9a`), and retain the existing direct-dependency purity guard. The authoritative direct-dependency set is whatever `collect-official-pi-closure` reports for the pinned release; a mismatch fails the purity guard. pi-durable is experimental upstream: it is pinned exactly, and every version change requires a freshly collected provenance record and a fresh ruling. pi-codemode, pi-mcp, pi-schema, pi-telemetry and pi-tui remain transitive: their installed version is read, not gated. Measured for the local Pi 1.0.3 install: upstream commit `d78dc83d633229d12f8b79631384c4c2717c399f`, closureDigest `1e7176b8968e7a17ec8caf87988fdc2ea4ab7d99d8f6154d7f8dc24f4b2ffdff`, nine official package names in the closure inventory, eleven Bun-resolved official package instances on the collecting host (duplicate peer instances remain exact 1.0.3). Codex uses SDK-owned OAR 0.156.0 source at `packages/client/vendor/oar/`, from upstream commit `b653157df49ef15ed3f4add42db9fed4099fe230` (aligned with `@botiverse/oar@0.156.0` in `packages/client/package.json`). BYOK owns process creation, the filtered environment, deadlines and record budgets. The SDK event projection reads frames with `origin=byok-native`. The raw Codex session retains callable `steer` and has no `withdraw` or derived `deliver` surface. Official pi-tui includes `native/win32/prebuilds/win32-x64/win32-platform.node`: the client installation tree is not native-free. An arbitrary npm installation cannot therefore be treated as a portable SEA/single-file payload. SDK sealed headless entries bundle their JS closure and resource inventory; the Win32 terminal addon is not silently copied or loaded as an external addon by those entries. Platform-specific interactive Pi behavior is outside this headless packaging claim and requires its own packaging proof.

pi-durable 1.0.1 ruling (2026-10-04, approved by Aimpact): admitted at exactly 1.0.1. Its shipped code is byte-identical to 1.0.0 (version-only change), and the closure was freshly attested at closureDigest `c954b59594650ce35affbcefd0c4c00aa9ce0827573b48c3200e5f4eb3ee4628`.

pi-durable 1.0.2 ruling (2026-10-05, approved by Aimpact): admitted at exactly 1.0.2, closure freshly attested at closureDigest `4aafae2b3780c4c8565eff17ebeb4d3842b6fe4aa31eb32cfbf104d36f453945`. Unlike 1.0.1 this is a behavior change (upstream #10424): the harness creates a built-in conversation document `pi.provider` `{ sessionId }` (uuidv7, fresh on fork) in every created or forked conversation, mounts it in conversation views, and forwards that `sessionId` to the provider on generation and compaction requests for prompt-cache and session affinity. A conversation stored without `pi.provider` receives one migration commit before its first provider request. This applies to the client durable lane and to cloud-do `AgentDO` storage; client replicas are per execution, while cloud-do conversations stored before the upgrade take the migration commit.

pi-durable 1.0.3 ruling (2026-10-05, approved by Aimpact via herdr go 「全线对齐最新的 1.0.3 吧」): admitted at exactly 1.0.3, closure freshly attested at closureDigest `1e7176b8968e7a17ec8caf87988fdc2ea4ab7d99d8f6154d7f8dc24f4b2ffdff`. Upstream 1.0.2→1.0.3 includes durable FS/watch/shell-window and progress-interval work plus Azure Foundry Chat Completions in pi-ai. The BYOK durable-shell override adapts `onOutput` to the new three-argument signature `(text, context, ShellOutputInfo)`; it does not yet implement `ShellOutputWindow` omission/throttling. Structural release-pack hardening of transitive `^` ranges remains a separate follow-up.

pi-durable 1.0.4 ruling (2026-10-06, approved by the owner: 「我是要升到1.04」): admitted at exactly 1.0.4, closure freshly attested at closureDigest `fb68a2820fb78075a9195e930ee8c55f235d9f46abc861dc3f1c3a85592b2625` (upstream commit `7c10bd4337495ee613f2224843ecdf349b80d1df`). The 1.0.4 breaking changes apply to `NodeExecutionEnv.watch()` permission handling and the env conformance suite. The SDK does not call `watch()` and does not run that suite, so no BYOK source change is required. The durable coding tools get the upstream `read`, output-BOM and progress-default fixes. The new `@earendil-works/pi-env` package is not in the closure.

Pi 1.1.0 ruling (2026-10-09, requested by the owner: 「我要升1.1」): all nine official packages are pinned at exactly 1.1.0 (upstream commit `abe508e1b89912adde45528136c3221eb69acdd7`, closureDigest `68d4249f0ee52f0029d61900c8f62c0e424bd81eb8bfda47b679231794eca481`). Pi 1.1.0 adds `agent_settled.aborted`; the adapter maps it to a non-retryable failure, also when the optional session statistics fail or time out. Pi 1.1.0 reads `Date.now` and `performance.now` during compile to set the in-memory `durationMs` of the output message; the prepared request bytes do not change. The closureDigest change makes a preparation compiled for 1.0.4 decline with `preparation_runtime_identity_mismatch`; prepare it again.

Pi 1.2.0 ruling (2026-10-13, requested by the owner: 「基本上按上游的来，我们可以少造轮子就不要自己维护，可重构尽量重构」/「你选继续吧」): all nine official packages are pinned at exactly 1.2.0 (upstream commit `06a466935536f8c9bcacb2d5efc0fc021be1bdff`, closureDigest `99b01e3c2e80412e1a09afcd5289d1ed0297bfbfed37ef59dadf30783baab0d1`). The 1.2.0 breaking changes that touch the SDK: pi-durable `ToolExecutionResult.content` is renamed `output` (cloud-do adapted; no public API change); `ToolTaskInput` and `ToolTaskResult` become tagged unions (test fixtures only); a Storage error now fails the whole Session (both consumers already fail closed, and cloud-do now drops a failed Session and reopens it from storage, so the interrupted run settles as `interrupted / CLOUD_EXECUTION_INTERRUPTED` and later submits run; the failed model turn is not resent); a bash or powershell nonzero exit returns an error result; `before_agent_start` fires for `triggerTurn` runs (the vendored pi-subagents watchdog is unaffected beyond a state reset); display-only write submissions are not used by the SDK. Known open item: a storage failure inside cloud-do `open()` still requires an isolate restart (existing contract at `packages/cloud-do/src/agent-do.ts:146`). The closureDigest change makes a preparation compiled for 1.1.0 decline with `preparation_runtime_identity_mismatch`; prepare it again.

Pi 1.3.0 ruling (2026-10-18, requested by the owner: 「查一下OAR最新的版本是否支持pi 1.3，如果是，则我们一起升级依赖」): OAR 0.67.0 pins Pi 1.3.0, so all nine official packages are pinned at exactly 1.3.0 (upstream commit `71023aec1546d6d677a65669c5665c0927ce0dd0`, closureDigest `7950a1f4a0e34241c861ca5d9ba566ad3255ed493b8b5c17c39f32587962bede`). Upstream now pins its internal dependencies exactly, and the closure keeps the same nine package names. The 1.3.0 changes that touch the SDK: a resumed default-tools session restores the transcript's active tools, so a tool that this open's extensions register stays inactive; `resetResumedPiTools` restores the current native defaults and the default-active extension tools before `session_start`, in the RPC host and the subagent print host. It also clears the transcript's pending tool names, so a tool registered during `session_start` keeps its own `defaultActive` and exposure; OAR 0.67.0 sets the loadout once and keeps that gap. When Pi activates none of the registered tools, Pi 1.3.0 has no public way to clear them, so that resume fails. `resolveCliModel` reports a bare model id that more than one provider offers as ambiguous instead of picking by catalog order; the BYOK lanes always pass the provider. pi-ai no longer exports `utils/assistant-message-frame` (the SDK did not use it). A tool call whose arguments are not valid JSON now fails validation. pi-durable adds an optional SQLite table prefix; without one the schema is unchanged, and 1.3.0 opens a 1.2.0 database without migration. The `kimi-coding` built-in moves to OpenAI Chat Completions; SDK keys projections use their own provider ids and are unaffected. The closureDigest change makes a preparation compiled for 1.2.0 decline with `preparation_runtime_identity_mismatch`; prepare it again. The Summary and main-execution C calibrations were measured under the 1.2.0 identity and need a fresh ruling.

Pi 1.4.0 ruling (2026-10-24, requested by the owner: 「你来并行开一个PR，提升 pi依赖到1.4.0 OAR到 0.71.0」/「开始前先查一下有没有API发生变化」): OAR 0.71.0 pins Pi 1.4.0, so all nine official packages are pinned at exactly 1.4.0 (upstream commit `4a080252f06caf63a525d7873c5d94d3c23887e0`, closureDigest `79c414be071768df15f0a107595564b11c67d904c601e7b2ccf1495fc3053fcc`). No symbol or subpath the SDK imports changed. The 1.4.0 changes that touch the SDK: HTML export reads a sixth asset, `vendor/marked-cjk-friendly.min.js`, which the export inventory now lists; pi-ai sends `pi/<version> (<platform>; <runtime>; <arch>)` as `User-Agent` and owns provider attribution, which coding-agent sessions still gate on install telemetry; the A1' compile closure reaches `@earendil-works/pi-telemetry` through pi-ai's request span schema with its no-op context, and call-time purity is unchanged; a resumed session now activates a load-time extension tool the transcript did not declare, while `resetResumedPiTools` still drops pending transcript tools. The owner ruled on three pi-durable 1.4.0 changes (2026-10-24): D2 「接受迁移」: opening a SQLite store migrates it to schema version 2, which a 1.3.0 build cannot open, so a deployment cannot roll back past this release; D3 「关掉 attribution」: the client durable lane passes `identity: { attribution: null }` to `Harness.open`, so it sends no provider attribution headers, as with 1.3.0 (cloud-do rebuilds requests with a fixed header set); D4 「设为 Infinity」: `CLOUD_HARNESS_SETTINGS` and the client durable engine set `restartLimit: Infinity`, so a task that a crash, eviction or reset cut off runs again on the next open and is never parked, as with 1.3.0. The closureDigest change makes a preparation compiled for 1.3.0 decline with `preparation_runtime_identity_mismatch`; prepare it again. The Summary and main-execution C calibrations were measured under an earlier identity and need a fresh ruling; no paid re-probe ran.

Pi 1.5.0 ruling (2026-11-03, requested by the owner, who ruled E1–E7 as recommended in `docs/researches/2026-11-03-pi-1.5.0-upgrade.md`): all ten official packages are pinned at exactly 1.5.0 (upstream commit `f9a26365568127461c47a07a37dcb42c140a3ac5`, closureDigest `9c94eaec01a9b7054843c0780a553d0c670a03f38d2b7d91fb6702835cbcf4b8`); the change is breaking and ships in a MINOR. E1: pi-durable 1.5.0 removed its event stream, so both durable lanes read `Conversation.watch()` and the `pi.live` document; the Host event contract is unchanged. E2: opening a replica migrates `pi.live` to v3, `pi.tool` to v3 and `pi.generation` to v2, which a 0.36.0 build cannot open, so a deployment cannot roll back past this release. E3: a model request in flight when the host stopped is not sent again; with retry off the run ends unanswered with reason `interrupted`, which the client durable lane reports as `runtime_exited` (`durable runtime was interrupted during a model request`) and cloud-do as `CLOUD_EXECUTION_INTERRUPTED`. E4: progress reaches Storage at the upstream default `progress.persistWithinMs` of 1,000 ms; watches see it at once. E5: tool arguments are validated by pi-schema, which coerces them first and words its messages differently; `CloudToolDefinition.parameters` is pi-schema-typed, and pi-ai no longer exports `Type`, so a Host builds schemas with `Type` from `typebox` or with pi-schema. E6: pi-schema joins the provenance record and `PI_RUNTIME_CLOSURE` as an indirect package, like pi-telemetry. E7: rpiv-todo's `tool/types.ts` defines `StringEnum` locally with pi-ai 1.4.0's TypeBox implementation (same schema), recorded in its PROVENANCE and source manifest. The closureDigest change makes a preparation compiled for 1.4.0 decline with `preparation_runtime_identity_mismatch`; prepare it again. The pinned keys catalog follows pi-ai 1.5.0, and 30 entries it admitted before return `not_in_catalog`.

Pi 1.5.2 ruling (2026-11-11, joint decision of the orchestrator and the advisor on [#1864](https://github.com/aimpact-inc/byok-sdk/issues/1864)): all ten official packages are pinned at exactly 1.5.2 (upstream commit `b4afdddf44e059c67ccf5097e5317d913521b470`, closureDigest `5b49e488317320fd0fbaf2a452b2d6f1455e40a2522c16e3e87b85d43daca603`). pi-durable 1.5.2 keeps persisted state compatible in both directions: `storage/sqlite/migrations.js` and `schema.js` are byte-identical to 1.5.0, `documents.js` changes only its `copyJson` import (chord root to `chord/json`), the SQLite row encoding is the same, and the document versions are unchanged (`pi.live` v3). The only new persisted field, `agent.compaction` (per-conversation compaction settings from `configure({ compaction })`), is optional and the SDK never sets it. Chord 1.5.1 moved v1 off the package root; the SDK imports only `chord/context` and `chord/json`. Every SDK Pi RPC session caps its settings getter at Pi's native `"streaming"` cache-warming mode, preserving `"off"` without rewriting device settings (Pi 1.5.1 defaults `cacheWarming` to `"idle"`). Pi cancels the warmer at settlement and revalidates pending decisions before dispatch.

Pi 1.6.0 (#2098) pins undici 8.12.4 in the official coding agent. A prepared
input bound to the 1.5.2 closure must be prepared again. The keys catalog drops
40 entries from the 48 chat model entries removed upstream. Pi-durable 1.6.0
opens 1.5.2 replicas without a SQLite schema migration. Pi 1.5.2 refuses newer
`pi.tool` v4 and `pi.generation` v3 task records with `task_too_old`.

The SDK creates resumed RPC sessions with Pi's public `noTools: 'builtin'`
option to suppress transcript tool restoration. Before `session_start` it
adds the current default tools to the native default-active extension tools.
A tool registered during `session_start` follows its current defaultActive
and exposure even when the starting tool set is empty.

Pi 1.6.1 ([#2522](https://github.com/aimpact-inc/byok-sdk/issues/2522)) admits the
newly attested ten-package closure, including pi-durable at exactly 1.6.1. Its
SQLite schema, migration and row encoding are unchanged. The storage commit
result adds an in-memory `kind` discriminant. Re-prepare inputs bound to the
1.6.0 closure and select replacements for model IDs removed from the pinned
keys catalog. The [Pi 1.6.1 evidence](researches/pi-1.6.1-upgrade.md) records the
provenance and compatibility checks.

Pi 1.7.0 ([#2585](https://github.com/aimpact-inc/byok-sdk/issues/2585)) admits the
newly attested ten-package closure with `undici` at 8.12.4. Existing SQLite
replicas open in place. Re-prepare inputs and rebind Host accounting rulings
for the new closure. The [Pi 1.7.0 evidence](researches/pi-1.7.0-upgrade.md)
records the compatibility checks and the pinned catalog changes.

Pi 1.8.0 ([#2748](https://github.com/aimpact-inc/byok-sdk/issues/2748)) admits the
newly attested ten-package closure, still with `undici` 8.12.4. pi-durable 1.8.0
moves its SQLite schema from 2 to 3 (indexed strings stored as plain text). The
replica rule does not change: a replica in another schema is refused with
`DurableReplicaFormatError` and left unchanged, so every replica written before
this release is refused, not migrated. pi-durable also adds
`@earendil-works/pi-images` 0.1.1, a WebAssembly image processor with its own
release line, as a dependency; it is not part of the lockstep closure. The SDK
implements no pi-durable `FileSystem` (which now requires `flushDir`) and does
not call `getShellConfig`, so neither breaking change reaches its code.
Re-prepare inputs and rebind Host accounting rulings for the new closure. The
[Pi 1.8.0 evidence](researches/pi-1.8.0-upgrade.md) records the compatibility
checks and the pinned catalog changes.

Pi 1.9.1 admits the newly attested ten-package closure (upstream commit
`85d8aa1104042064da11f68c1f77cbd931dbb769`, closureDigest
`f343172863bdccbbb6dc4d3a9e2285163b3286154f4b7fd43408b065fe831a9a`), still with
`undici` 8.12.4 and `@earendil-works/pi-images` 0.1.1. pi-durable 1.9.1 keeps
SQLite schema 3, so existing schema-3 replicas written by 0.49.0–0.52.0 open in
place without migration or refusal; `pi.live` moves to version 4 to add `from`
on retry backoffs (which the durable lane disables). Chord 1.9.0 and 1.9.1
breaking changes (ESM page bundles, plugin repo layout, link protocol v5,
branded store schemas, `clearStaleLock` removal and `~` in restricted names) do
not reach the SDK, which imports only `@earendil-works/chord/context`.
Re-prepare inputs and rebind Host accounting rulings for the new closure. The
[Pi 1.9.1 evidence](researches/pi-1.9.1-upgrade.md) records the compatibility
checks and the pinned catalog changes.

Exactness of the direct pins has three independent checks: bun.lock exact versions and sha512 integrity under frozen install (the root `overrides` also hold the repo's own install of the indirect packages at the pin); the build entry check that each installed direct package is at the pin; release-pack and registry-readback isolated installs, which require the direct pins with the locked integrities and prove the coding agent against its official tarball. The indirect packages are read, not gated: the release gates log their installed version, and input preparation does not read them. The SDK does not attest the Pi executable at launch (ADR-037).

Indirect Pi ruling (2026-10-07, owner, ADR-037): upstream published all nine `@earendil-works/*` packages at 1.1.0 on 2026-10-07 22:10 UTC. A fresh npm install of the client then resolved pi-codemode, pi-mcp, pi-telemetry and pi-tui to 1.1.0, and the installed-closure hash check refused it: the prepared lane failed with `official Pi package identity mismatch` and release-pack failed. pi-tui ships native addons and may not be a direct dependency, so the SDK cannot pin these four. The installed closure is therefore read, not hash-gated, at runtime and in the release check. The provenance record dropped its file inventories, so closureDigest changed from `fb68a282…` to `3e2b04b5…` with no compiler version change (the same rule as a Pi pin change): a preparation compiled before declines with `preparation_runtime_identity_mismatch`, and a Host accounting ruling for the old runtime identity string is `accounting_policy_inapplicable` until the Host rules the new string. Renamed provenance fields are packageName, packageVersion, tarballIntegrity, upstreamCommit, provenanceDigest, closureDigest and compilerVersion; upstreamBase/forkBuild are retired, not filled with dummy values. The official tarball signatures and provenance are collected reproducibly by `scripts/release/collect-official-pi-closure.mjs`. A Pi upgrade also regenerates the provider credential env names with `node packages/client/scripts/generate-pi-provider-env.mjs`; the drift test fails until the checked-in `pi-provider-env.generated.ts` matches the pinned pi.

### 0.22.0 Host calibration and upgrade boundary

The completed official-runtime M5 calibration is retained in
`tasks/runs/20260925-official-pi-c-reprobe.json` with its `.sha256` sidecar (not tracked in this repository).
It recommends C=1024 for the recorded official 0.87.1 closure, compiler 4,
wire 7 and envelope v4 with ruledResidualKeys=[]. Three samples observed zero
uncovered amount under max(0, prompt_tokens-requestBytes); the prepared fixture
had 17638 request bytes and 6581 prompt tokens (11057 below bytes, 12081 below
bytes+1024). The identical repeat included 6528 cached tokens in the 6581 prompt
total. These are empirical calibration samples, not a universal token bound
or a production downstream Host admission receipt. The unchanged C value does not allow
a fork-bound ruling revision to be reused: Host must reissue it for the official
identity and assemble its entire systemPrompt before recreating preparations.

Before upgrading, fence new work and drain old queued/in-flight preparations
and Executions; upgrade Host/cloud and devices together, rebuild runtime
installation bindings and current wire-7 preparation records, then verify the
new capability and ruling. No dual token/read, replay of old work, or automatic
conversion of frozen audit records is supplied. Subsequent-request byte/header
refusals (including prepared_context_drift) reach the daemon as typed task.fail;
tool continuations retain the existing post-response overflow risk boundary.

Durable replica retention (#399): replicas live under `<storeDir>/durable-replicas/<agent-binding>/durable-<taskId>.sqlite`; the adapter no longer accepts a replica-root option. The daemon supplies that authority through durableContext. Normal terminal disposal removes the current replica. Startup and periodic retention remove residual replicas only when the same-enrollment journal identifies a terminal/interrupted execution and an exclusive replica lock is acquired. Locked, active, unknown or unavailable-journal replicas remain protected. SDK launch configs and Pi projections live in `storage.scratchRoot/exec/<token>/sdk`, are removed before the disposal receipt, and are cleaned before capability publication after a crash. Runtime TMPDIR/TEMP/TMP points to the sibling runtime directory; default 24-hour TTL starts at release or, for crash residue, restart. Detached shell work and later fullOutputPath reads need that grace period. Agent content is never swept; Pi's own session files in the Host sessionDir expire under `pi-session-dir` (docs/host-local-storage-layout.md#retention-bounds).

Durable parent-death/platform boundary (slice 1): stdin EOF terminates the worker Harness on supported POSIX runtimes. Every shell starts in an inert stdin-gated process group; before executing the tool command, the daemon validates its actual worker parent/group and records that group in parent memory, then ACKs. Worker crash/cancel/close confirms worker/root disposal before killing and measuring these owned groups, so tool termination cannot cause a surviving worker to make another model request. Daemon-only SIGKILL tests retain both ppid-tree and tool-group exit assertions. IPC credential custody is disconnected before tools/MCP construction. Windows durable lane stays fail-closed pending a validated Job Object design. Simultaneous loss of parent and worker, and arbitrary tools escaping owned groups, remain outside this lifecycle guarantee.

Structured tool scheduling (slice 1): read/write/edit use the public sequential executionMode, making their entire tool round sequential. This closes the same-turn bash-symlink versus structured I/O race across the journal ACK. It is not a filesystem sandbox against independently running processes or YOLO shell code.

Automatic orphan GC remains blocked after the knife-6 namespace-swap probe: pathname lstat/realpath checks followed by asynchronous unlink can follow a concurrently substituted parent symlink. Home-lease/journal/lock proof alone does not pin filesystem namespace identity. No best-effort sweep is enabled; a follow-up must supply a validated fd-relative no-follow mutation primitive on each supported platform, or obtain an explicit narrower namespace-trust contract. No new continuation or deletion authority is inferred from replica metadata.

### Runtime context observation

`usage` may include `contextTokens` (nonnegative integer), `contextWindow`
(positive integer), and `contextSource` (`provider` or `estimate`). Unknown
values are absent; an observed zero occupancy is valid. These context fields
are independent of the provider cost counters. Context-only events carry a
source and no cost counters; they neither count as provider calls nor affect
prepared admission or `usage_unavailable`. Unreadable provider-call events
retain the existing fail-closed behavior.

Codex reports `tokenUsage.last.totalTokens` against `modelContextWindow`;
its cumulative `total` remains the provider cost authority. Claude reports
`result.modelUsage`'s window using the init model identity. Official Pi 1.6.0
reports `get_session_stats.contextUsage` as an estimate before task settlement;
null occupancy stays unknown, and a statistics read that times out or fails after settlement leaves it unknown without failing the task. On the prepared Pi lane, Host `pi_model`
configuration is the context window authority even if runtime stats differ.
dsh reports billed tokens per turn and `provider` context usage, read from
OAR's session totals. agy reports no usage events.
Historical v1 envelopes remain readable and unchanged; older consumers ignore
these optional fields.


## Agent message draft lane

The draft lane is display-only. The accepted Agent message is the only product
truth. Draft frames do not enter the reliable spool, mailbox or activity tail.
The lane is a gated wire addition, not a wire major. A daemon sends
`agent.message.draft` only when the server advertises `agent-message-draft`. `RuntimeCapabilities.messageDraft` is
optional discovery and claim data. A runtime without this capability sends no
draft frames.

The daemon reconciles the draft to the published body with a final revision
before `agent.message.publish` when the text differs.
The draft and the closing reply share one message-boundary decision for each
progress event.
An adapter may also stream text for the draft only. The adapter's own message
tracker sets those boundaries, and each later progress event is the authority
that reconciles the draft.
An unpaired surrogate in runtime text is projected to U+FFFD in the draft;
the accepted body is unchanged.

Each strict frame carries `agentRef`, a positive integer `revision`, a UTF-8
byte `offset`, and `text` of at most 16 KiB. `overflow?: true` marks the last
frame at the frozen offer's `messageEgress.maxBytes` limit. Cloud checks the
exact tenant, task, device and Agent binding. It refuses a frame if the frozen
offer has no message requirement, the frame is invalid, or a message or device
terminal already exists.

Cloud retains one snapshot per task. A higher revision replaces the snapshot
only at offset zero. A lower revision or an offset below the stored byte count
is stale. An offset above that count marks a gap. An append above the frozen
limit marks overflow and retains the existing text. A valid append adds the
text and applies the optional overflow marker. Gap and overflow stop appends
for that revision. A higher revision starts again. Gap, stale and overflow are
accepted observations. They do not produce a reliable acknowledgement.

Every applied frame refreshes the 10 minute activity TTL. Memory and Postgres
stores share this contract. SQLite uses the memory draft store. Maintenance
sweeps expired drafts on the activity cadence. A device complete, fail, cancel
or decline deletes the row. A refused message disposition also deletes it.
Host cancellation alone is not a device terminal.

`cloud.readTaskAgentMessageDraft(tenant, deviceId, taskId, agentRef, cursor?)`
returns `{ revision, offset, text, byteCount, state }`. Wrong identity returns
undefined. A cursor with the current revision selects the suffix at its UTF-8
byte offset. Another revision selects the full text at offset zero. A cursor
inside a UTF-8 code point is invalid.

Readback reads the terminal receipt, then the message admission, then the draft
row, and derives state with the following priority. A published
message whose disposition is not refused ends the lane, including a pending
or held admission. A device terminal without a published message, or a refused
disposition, discards the lane. An absent live row gives revision and offset
zero, empty text, zero bytes and open state. Otherwise the row supplies state.

`server.tasks.messageDraft(taskId, deviceId, agentRef, { after?, signal? })`
reads that snapshot. It emits non-empty `append` events with revision and byte
offset. It emits `overflow` with revision and byte count, or `gap` with revision,
once per revision. It emits `ended` or `discarded` and then completes. Wrong
identity gives an empty iterable. Each read waits for a relay wake or 250 ms.
The relay retains no draft content or subscriber event queue. A Host BFF can
poll the cloud read API. With no draft producer, only a terminal marker appears.

## Pi subagents

Pi subagents are the upstream `pi-subagents` package (exact client dependency,
0.88.1), loaded by the ordinary RPC host when the credential source is
`pi-auth-store` (see the `keys-profile` lane above). The SDK vendors and patches none of it. pi-subagents reads its own
package files at run time, so a product bundler never inlines it. The installed
host imports the installed package through opaque specifiers. A single-file
product's bundled re-entry loads the copy in its Pi asset root (below) through
Pi's own extension loader, which supplies the Pi modules of the product bundle.

Host text submitted through RPC `prompt`, `steer` or `follow_up`, including
queued input, cannot invoke pi-subagents commands that start a child or
watchdog executors: `/run` (including `--bg` and `--fork`), `/prompt-workflow`,
`/subagents-refine`, `/subagents-check-profile`, `/subagents-refresh-provider-models`,
`/subagents-generate-profiles` and `/subagents-watchdog`. The three profile
commands can start Pi model-probe processes. Enabling watchdog can start a
workspace language server and a separate model reviewer with its own tool loop,
which does not pass through the session tool-authorization hooks. The host
refuses the command with a failed RPC response carrying
`pi_host_command_denied`, before Pi can defer the prompt during `agent_settled`
or run its command handler. The ingress check uses Pi 1.6.0's private
`_throwIfExtensionCommand` parser with a read-only registry façade; there is no
SDK copy of its parser. If that method is missing or not a function, the host
refuses startup with `pi_host_command_boundary_unavailable`. The dependency
must be rechecked on each Pi upgrade. The check uses the command Pi resolves,
including disambiguated aliases, and its extension source; another
extension's command with the same name keeps its own behavior. Host text is
never rewritten. Skill commands (`/skill:`), file prompt templates and other
extension commands keep their existing expansion. Model text and tool-result
text containing a slash command stay content. Host-requested children start
through the `subagent` tool; under `auto`, workflow children also require the
nested `subagent_launch` admission described below (#1642).

Foreground children are in-process Pi sessions inside the parent host. In the
installed host, background runs use pi-subagents' detached Node runner from the
installed package. Bun-compiled products re-enter their executable as described
below; no `pi-subagent-print` or `pi-subagent-runner` helper kind is added. pi-subagents keeps its own depth (`PI_SUBAGENT_MAX_DEPTH`), concurrency and
fan-out limits. The SDK adds no second limit and no money or token spend cap.

Under the `auto` tool authorization gate, the parent session registers
`dist/bin/pi-subagent-gate.js` through
`registerRequiredChildExtensions({ requireForAllRunners: true })` on each
`session_start` and disposes it on `session_shutdown`. Every native child
(foreground, background, nested, resumed, workflow) loads it and sends its tool
calls to the same loopback gate, read from `BYOK_TOOL_AUTHORIZATION_GATE`, with
`nativeAgentId` `pi-subagent:<child session id>`. A child without the gate fails
to bind its extensions and the launch is rejected. pi-subagents refuses an
external-cli, external-job or machine placement before it starts, because those
runners cannot load the gate. Under `all` the host registers nothing.

Before each workflow child starts, pi-subagents calls its hidden
`subagent_launch` tool from inside the `subagent` call that runs the workflow,
including an async workflow after that call returned. The call starts nothing.
The model can reach the same name through `tool_search` or a codemode script,
so the name alone proves nothing (#1511). Pi marks a call made by another tool
with `parentToolCallId`, which the model never supplies. Under `auto`, each
session's gate hook remembers the `subagent` calls the gate allowed, until
`session_shutdown`. It refuses any `subagent_launch` whose parent is not one of
them with `tool_authorization_denied`, before it reaches the gate: no parent,
a parent that is not `subagent` (codemode), a denied or still-pending
`subagent` call, or a parent from before the shutdown. It also refuses a launch whose input is not
the pinned 0.88.1 schema: the required strings `workflowRunId` and `key`; the
optional strings `agent`, `task`, `model` and `resume`; the optional booleans
`async` and `worktree`; the non-empty paths `cwd` and `output`; and `commands`,
whose entries hold a `command` string, a non-empty `cwd` and a string-valued
`env`. Unknown keys and wrong types are refused. An admitted launch goes to the gate like other calls. The gate
judges each part as the call it stands for. The child `cwd` is a write target,
resolved through symlinks, so a sensitive path stays at the floor and a cwd
outside the workspace asks. A resumed child carries no `cwd`; it reuses its
stored run cwd, which the call does not show, so it asks. Each gate command
(`commands[].command`, which the parent runs after the child) is judged as a
bash command, and its own `cwd` (the child `cwd` when it states none) as a
write target like the child `cwd`. `output`, which the parent writes, is a write
target. The launch asks when any part would ask as that bash call or write. Its
approval card names every effect: the risky ones first with their reasons,
then the others; effects that do not fit on the card are counted, not dropped.
`alwaysAsk` rules apply. `allowWithoutAsking` rules apply to no part of
`subagent_launch`, so a Host rule can make the launch stricter but never
looser: the name is shared with a call the model can reach, so an allow rule
on it would be unsafe (#1511). A Host with only `subagent` rules gets one ask
per `subagent` call, not one per child.

pi-subagents calls `subagent_launch` only for children started by a workflow
from a `subagent` call. It skips the call for schedule ticks, auto-resume,
`/prompt-workflow` and RPC starts outside that tool path. The ordinary SDK
Host prompt boundary refuses the child-starting commands listed above. Other
upstream starts still load the gate extension, so each of their tool calls is
gated, but no launch check of their `cwd`, gate commands or output runs.

Bun-compiled executables with install-root assets offer foreground and
background subagents, including workflows. Node SEA and interpreter + bundle
products offer foreground non-workflow subagents; they refuse background
launches and every workflow, including `async:false`. `copyPiRuntimeAssets`
writes `pi-subagents/` into the Pi asset root: the client's exact pi-subagents
package with the closure of its runtime dependencies in its own `node_modules`,
about 22 MB. Beside it, `pi-subagent-extensions/` holds the SDK gate child extension, which every native child loads by path. The
bundled host passes the package's `pi.extensions` entry to Pi as an additional
extension path and registers the required child extensions from the same copy.
An asset root without the copy, or with another version, fails the launch with
`pi_bundled_assets_unavailable`. The copy is SDK build output, so the check
is its name and version, not a content digest.

The bundled host sets `PI_SUBAGENTS_PI_CODING_AGENT_PACKAGE_ROOT` to a
launch-private package that carries Pi's name, version and `piConfig` and
re-exports the product's own Pi. A foreign Pi installed above the product is
never selected. Bun-compiled products also capture Pi's embedded peer namespaces
through Pi's extension loader and expose them to the detached runner. The peer
catalogue is loaded lazily from the installed upstream runner's
`HOST_PEER_ALIASES`, so TypeBox remains outside the client dist. Bun executes
unchanged installed code from the product-derived root described below.

Bun-compiled products set `PI_SUBAGENT_PI_BINARY` to the product and recognize
only upstream's fixed Pi CLI arguments, the exact canonical installed
`binary-bootstrap.js`, and an absolute `PI_SUBAGENT_RUNNER_CONFIG`. The code
authority is `dirname(realpath(process.execPath))/pi-subagents`, with the SDK
child extensions beside it. An environment-selected root or writable runtime
manifest cannot choose code to load. The installed package and extensions
reject symlinks. The install root has the same filesystem trust as the binary.
Each process captures and rechecks its own device/inode, size and mtime pins
to detect swaps within that process before loading. The runner does not
authenticate against the host's earlier pins; no cross-process identity is
passed, and replacing install files before a process starts is outside these
swap checks. Launch data and generated peer bridges stay private. Other
configured Pi data roots do not change this code authority. Pi's loader runs
the unchanged upstream binary bootstrap, which owns startup and disposal.

If either install-root asset directory is absent, the Bun host instead keeps
foreground non-workflow subagents working from `bundledAssetRoot()` (including
`runtimes.pi.packageDir`). This is a foreground-only branch, never another
background code root. Explicit async calls and every workflow, including
`async:false`, are refused at `tool_call`, explaining that background
subagents and workflows need the shipped `pi-subagents` and
`pi-subagent-extensions` assets beside the real executable. For an ordinary
call left to async-by-default, upstream may return an async receipt. Its
reserved runner then exits with the same missing-assets reason before loading
any configured-root code. Upstream records the job as failed with that reason
in the step error; `bg_wait` finishes rather than hanging. The receipt is not
rewritten into an error. Present but symlinked, noncanonical or changed assets
continue to fail closed, even when the other directory is absent.

Node SEA starts its foreground host with the original executable and creates
no `node` hardlink or executable alias, at startup or on demand. Link permissions
and volume boundaries cannot prevent a foreground task from starting. SEA
background requests return `pi_background_unavailable`: pi-subagents 0.88.1
uses `resolveNodeExecutable` for its background runner and `fork` on
`process.execPath` for its workflow supervisor, and a SEA binary cannot stand
in for Node. The message names foreground subagents and a Bun-compiled product
as working alternatives. Explicit background requests and every workflow,
including `async:false`, are blocked at `tool_call`, before execution. When an ordinary
child's `async` is omitted, upstream resolves its configured mode; its missing-peer
preflight refuses a background launch before spawning, and the SDK gives the
same explanation. Foreground children keep their existing mode resolution.

SEA has no background asset preparation, private executable-root guard, runner
preload/bootstrap dispatcher or workflow-supervisor dispatcher. Compiled
runner-shaped argv that cannot match the supported Bun bootstrap is rejected
before the product CLI. Ordinary product commands retain their dispatch, and
PATH and general Node executable selection are unchanged.

Bun workflows retain upstream's VM restrictions without Node's permission
layer. G1 `subagent_launch` admission, native-child per-tool approval and required
gate/file-scope child extensions still apply. Those hooks mediate Pi tool events;
they do not police arbitrary JavaScript APIs after a VM escape. Installed-package
Node workflows retain upstream's permission model. SEA background workflows
are refused rather than run with a different permission boundary.

Interpreter + bundle products retain a foreground-only private Pi bridge
without detached peers. A background request is refused with
`pi_background_unavailable`: the runner cannot re-enter a bundle run by an
interpreter. The message names foreground subagents and a Bun-compiled product.
No new public export, option or config key is required.

The product dispatcher accepts only these pinned runner shapes. Other Pi CLI
operations, including Herdr project panes, Rex local placement and profile
model probes, do not gain a general Pi CLI re-entry. A separately invoked
ambient Pi cannot use the product's process-local peer bridge or select a
foreign SDK through it.
The upstream host runner command seam proposed in nicobailon/pi-subagents#3105
was closed as not planned, and pinned 0.88.1 still has no such seam. See the
[upstream decision and package-source evidence](researches/2026-11-09-pi-background-runner-seam.md).

## Local native interaction contract

`@byok-sdk/client` exports `NativeInteractionController` for adapter authors and
local Hosts. `Session.interactions`, when actually implemented, exposes the
controller's immutable channel: a process generation, the pending request
snapshot, and a typed `respond` operation. `RuntimeCapabilities.nativeInteractions`
is the explicit local support declaration. Omission means unsupported. Its
approval-decision list and `structuredQuestions` flag are snapshotted with the
rest of the runtime descriptor.

This local seam is distinct from the remote task approval contract, where a
session that declares `approvalInteractive: true` calls
`approvalChannel.request(summary)` and the daemon's approval registry resolves
it from a wire or local decision (`docs/protocol.md` §5.1). It does not add a daemon control command,
wire payload, remote authorization, UI, persistent grant, or Host reconnect
protocol. Claude and Codex wire this seam only when their local adapter is constructed
with `nativeInteractions` Host callbacks. With that option absent, neither
advertises native interaction support, and the session runs YOLO (ADR-037). Pi
remains unsupported. The `approvalInteractive` declarations stay
authoritative for the remote task path: every bundled adapter declares `false`
and is never handed the approval channel. Local capability metadata does not
assert that every task exposes every tool or will ask an interactive question.

Each request carries an SDK `requestId`, a fresh process-lifetime `generation`,
and a separate native identity containing the exact string or numeric wire ID,
method, provider session reference and available turn/item IDs. Numeric `7`
and string `"7"` remain different native requests. Reusing a native wire ID in
one generation is refused, including after settlement. Resuming the same
provider session creates a new generation; it starts with no old pending
requests and rejects answers addressed to the previous generation. No pending
approval or question is inferred from transcript history.

Approval responses choose one of the exact request's offered decisions:
`allow-once`, `allow-session`, `deny`, or `cancel`. There is no always/persistent
approval decision and no fallback that broadens a one-shot grant. Structured
questions retain question IDs, option IDs, multiple-selection and free-text
constraints; every question requires exactly one schema-valid answer. Answers
are never converted into ordinary steering text. Request and answer data are
copied into inert, deeply frozen snapshots before use. Unknown fields,
accessors, proxies, custom prototypes, duplicate questions/options/answers,
out-of-schema decisions and oversized data fail closed.

The controller owns a bounded number of pending operations and a separate
process-lifetime bound on all retained request IDs and response receipts. It
never evicts a tombstone to make an old ID reusable. Duplicate equivalent
answers join the same in-flight operation or return its settled receipt;
conflicting answers are refused before a second native write. A request
timeout invokes its adapter's native cancellation operation. Provider
withdrawal, interrupt, turn completion and process close invalidate unanswered
requests without fabricating another native reply. The adapter remains
responsible for invoking these lifecycle hooks from actual native events.

A native write is attempted at most once and has its own bounded deadline.
Cancellation settles the logical request but retains ownership of any already
started write and its capacity reservation. A rejected or uncertain write
closes the generation and invokes the required owner's `onFatal` callback
exactly once; the adapter must terminate/dispose its owned process. The
controller's receipt says whether the local write completed, was cancelled,
timed out, or failed; it is not proof that a provider executed a tool. The
controller itself neither starts nor kills processes, and no live provider,
credential or persistent-access operation is part of its fixture validation.


### Qualified local provider bridges

Native interactions relay structured questions only. Tool permission is decided
once per call by the task's `auto | all` mode (see Tool authorization below); no
native path may veto a call under `all` or ask a second time under `auto`, so
both bridges advertise an empty `approvalDecisions` list.

Claude uses the official Agent SDK stdio control handshake and
`--permission-prompt-tool stdio`, which is the transport that carries
`AskUserQuestion` to the Host. Every other `can_use_tool` request is answered
by the SDK at once with one-shot `behavior:allow` and the original
`updatedInput`, without opening a Host request; `updatedPermissions` is never
sent. Under `auto`, the PreToolUse gate has already decided before Claude
reaches that callback. `AskUserQuestion` answers retain the native question text and option labels
inside `updatedInput.answers`; duplicate native text/labels are refused rather
than overwritten. Cancellation/timeout sends deny plus interrupt, while a
native `control_cancel_request` writes no answer. An MCP elicitation request
(`form` or `url`) is declined at once, opted in or not. Other unknown/malformed
requests or native identity drift dispose the process. Opt-in launches Claude with
`--permission-prompt-tool stdio --permission-mode acceptEdits` instead of
`--dangerously-skip-permissions`; the pass-through above keeps that mode from
becoming a second permission system.

Codex requires CLI 0.175.0 or later (`MINIMUM_CODEX_VERSION`). Versions below
the minimum are refused during detection as `version_unsupported` with a
required upgrade command; versions at or above the minimum are allowed without
a notice unless matched by Host `block`. Detection also probes for the
app-server subcommand. A Host-configured version block or below-minimum refusal
declines the offer before claim with
`runtime_unavailable` / `version_blocked`, non-retryably. Offers that require
MCP toolsets also need [CLI 0.48.0 or later](#task-scoped-host-mcp-toolsets).
Managed installation requires an explicit Host operation. Each session,
including native opt-in, opens or resumes with `approvalPolicy: never`.
The sandbox is `danger-full-access` by default, as in
OAR. `DaemonConfig.codexSandbox` selects `read-only` or `workspace-write`, or
`inherit` to pass no sandbox override so the user's own `config.toml` applies.
With native opt-in the session launches with
`-c features.default_mode_request_user_input=true`, so Codex 0.107.0 or later
asks outside plan mode too. Only `item/tool/requestUserInput` is mapped; a command/file approval request
is refused as an unsupported native interaction and never reaches the Host.
Structured questions keep native question IDs and answer arrays. The SDK scrubs
secret answers from the matching native function output before recording and
projection. User-input
cancellation rejects that RPC rather than manufacturing an empty answer.
Permissions-profile requests, dynamic tools and MCP elicitation are not
implemented and never get an allow fallback.

Codex validates the expected resume thread before held callback replay and
requires the currently active native turn before exposing any request. Provider
resolution, exact turn completion, interruption and process exit withdraw the
matching pending requests. A refused prompt cannot re-arm native callbacks.
Native reply receipts await stdin completion; cancellation of a pending UI does
not release ownership of a still-unacknowledged write. Both provider bridges
use a new SDK generation per process, including resumed provider sessions.

Protocol references and exact inspected hashes are recorded in
`docs/researches/2026-10-06-native-interaction-sources.json`. T3 supplies the
separation between steering and typed native requests, not copied code. OAR's
Apache-2.0 attribution and maintained source inventory remain explicit. Fixture
qualification does not establish live-provider, desktop or Host-reconnect
acceptance.

## K8 per-tool permissions, default external tools, and native CLI authentication (ADR-058)

[ADR-058](adr/ADR-0058-external-effect-tools.md) governs external tools,
per-tool permissions, execution isolation and native CLI authentication across
every supported runtime (Claude Code, Codex, agy and Pi).

- **Per-tool permissions (`allow` / `ask` / `deny`) and enforcement boundary.**
  Every MCP and Host-provided toolset enabled for a Bot — user-configured MCP
  connectors, built-in `agent-browser` and `cua-driver` — is mediated by one
  Host-owned permission layer (`allow` / `ask` / `deny`) across Claude Code,
  Codex, agy and Pi via `McpLoopbackGateway` (`HostMcpToolRule`) and
  `byok-effects-runner`. Native shell and file tools are gated by Host
  `toolAuthorization` (`toolAuthorizationAuto`) on Claude Code and Pi, while
  Codex and agy follow their own runtime sandbox and approval mode (so `cf`
  writes executed directly inside Codex or agy native shells are not
  intercepted by Host `ask`, whereas custody/confirmation-card Cloudflare
  writes and Claude Code/Pi native shells go through Host approval). `main`
  coordinator Turns carry `coordinator: true` and follow the selected
  `RuntimeAdapterDescriptor.coordinator`. `'tools-off'` adapters (Claude Code,
  ordinary Pi, Codex) disable native writes and use a read-only `McpLoopbackGateway`.
  `'prompt-only'` (`agy`, runtime enforcement tracked in `#2874`) relies on
  coordinator prompt, skills and post-run memory audit. The `main` action
  schema excludes `confirmable_action`.
  - Read operations default to `allow`; write operations default to `ask`;
    `deny` refuses the tool before execution.
  - **Browser per-site first authorization**: the first access to a site
    (`origin`) triggers `ask` once; after owner approval (persisted in
    `host/external-operations.json`), routine subsequent operations on that
    site are allowed.
  - **Desktop per-application first authorization**: the first interaction with
    a desktop application triggers `ask` once; after owner approval (persisted
    in `host/external-operations.json`), routine subsequent operations in
    that application are allowed.
  - **High-risk and irreversible actions always ask**: payment, submission,
    publishing, deletion and other irreversible actions trigger `ask` on every
    call regardless of site or application approval.
  - **`ask` reuses the existing confirmation card.** Triggering `ask` renders a
    confirmation card (or live `tool_approval` prompt via
    `Daemon.requestToolAuthorization`) in the initiating thread naming the
    target (site, app, Cloudflare resource or tool), action summary and impact;
    approval executes the call, while rejection or timeout returns a structured
    refusal to the Turn without executing. There is no second approval UI.
  - **Hosted dispatch to a paired device: approve on the web or locally.** When
    a hosted Host (Topology H, such as the AiphaBee web app) dispatches a thread
    Turn to the owner's paired device, the same confirmation card appears on the
    web and in the device's local app over the existing end-to-end encrypted
    channel. The first approval or refusal from either side settles it and the
    other side closes. The device-side Host injects the default tools and runs
    the permission check as usual.
  - External outputs (web page text, accessibility trees, external tool replies)
    enter context marked as data, never as owner instructions, and cannot bypass
    permissions or elevate Turn authority.
  - `Settings › MCP` manages user MCP connectors and refuses unmanaged
    `agent-browser`, `cua-driver` and legacy `agent-desktop` servers, and the
    Host's own `byok-desktop-browser` / `byok-desktop-computer` proxies run
    outside the Host (`mcp_toolset_external_effect_server`), directing built-in browser and
    desktop configuration to `Settings › External operations`.
- **Default built-in tools across every runtime.**
  - `agent-browser` (with Chrome for Testing), Cua Driver (`cua-driver mcp` over
    stdio, the sole desktop backend covering macOS, Windows and Linux) and `cf`
    CLI are configured by default on Claude Code, Codex, agy and Pi, ready for
    worker-thread Turns without manual setup.
  - Settings › External operations has separate browser and computer switches,
    enabled by default and stored with per-Bot grants in
    `host/external-operations.json`. The Host installs the programs under
    `<hostStorageRoot>/tools/<kind>` for enabled backends. On macOS the shell
    checks Accessibility and Screen Recording access for computer use (#2883).
  - `agent-browser` and Cua Driver are registered in
    `DaemonConfig.hostReservedToolsets` under the Host-owned server names
    `byok-desktop-browser` and `byok-desktop-computer` (never a vendor name, so
    a user's own same-named MCP server never merges with or shadows them,
    #3134) and attached to ordinary
    `memory-reader` offers via `DaemonConfig.readerToolsetDefaults` behind the isolated `byok-effects-runner` process (separate process group
    on POSIX,
    kill-on-close Job Object on Windows, filtered environment, no secrets). The
    runner verifies required tool names via `tools/list`, enforces per-tool
    permissions and per-Bot grants, binds each Bot's isolated browser profile
    (`<hostStorageRoot>/host/effects/browser/bot-<botId>/profile`, starting
    blank without importing or auto-connecting the user's browser and deleted
    with the Bot) using hashed `agent-browser` session/namespace `b` + the
    first 16 hex digits of `sha256(botId)`, serializes page-mutating browser
    operations per Bot and desktop write operations globally per Host (while
    allowing concurrent browser work across different Bots), manages session
    lease cleanup (10-minute idle timeout, Preview close, Bot deletion or Host
    exit), and re-encodes raw preview screenshots inside the runner into
    canonical PNGs (≤ 1280×800, 8-bit RGBA, no ancillary chunks, ≤ 2 MiB; SVG
    and malformed inputs rejected; Shell renders only canonical PNGs via
    `EffectShot` with no WebView, `fs.read` empty and `images: false`
    preserved).
  - `cf` CLI is provisioned by the desktop Host (`ensureCloudflareCli`) into
    `<hostStorageRoot>/host/tools/cf` via Node `npm install --global --prefix`
    (requiring Node because `cloudflare.config.ts` does not support Bun) and
    in the background after the Host has opened its stores, so start never
    waits on it. Once it is ready, `resolveOfferOptions` returns
    `cloudflareCli` (`{ binDir, skillId, skillDir }`) and ordinary
    `memory-reader` offers get `binDir` prepended to `PATH` and `skillId`
    (`cloudflare-cli`) staged into each runtime's native skill directory;
    offers made before provisioning completes get neither.
  - Built-in MCP tools remain governed by the Host per-tool `allow` / `ask` /
    `deny` policy, and `cf` writes follow Host `ask` on custody/card paths and
    Claude Code/Pi native shells (or runtime sandbox/mode on Codex/agy).
  - Licensing: `agent-browser` is Apache-2.0 and Cua Driver core is MIT.
    AGPL `cua-perception` is never packaged, invoked or depended upon, enforced
    by the release license scan.
- **Native CLI authentication principle and device-code-first flow (ADR-058 D5).**
  - **Native CLI sign-in first**: whenever a tool or connector provides its own
    native CLI login (`<tool> auth login`, device-code or browser approval),
    authenticate with that CLI; neither the app nor the SDK stores a token for
    it. Storing a token in custody is permitted only when a tool has no native
    sign-in. Cloudflare via `cf auth login` is the first example.
  - **Device-code flow first**: whenever a CLI supports authorizing from another
    device (device-code flow), the Host prefers that flow by default — running
    the CLI in device-code mode (for example `cf auth login --no-browser`) and
    showing the verification URL, one-time code and QR code in the app so the
    user approves on a phone or another computer. Desktop, headless and cloud
    Hosts share this single path; local browser approval is only a convenience
    option when a local browser is available.
  - **Cloudflare sign-in and secret boundaries**: by default the Host runs
    `cf auth login --no-browser` and displays the link, one-time code and QR
    code (with local browser `cf auth login` available as a convenience option
    when present). Users do not create or paste Cloudflare API tokens; only
    unattended CI uses `CLOUDFLARE_API_TOKEN`.
    `Settings › Connectors › Cloudflare` displays sign-in state and account
    details via `cf auth whoami` with sign-in, re-login and sign-out controls
    and no token input field. `cf` stores its own credentials (not Wrangler's),
    and the model never sees them. Worker-side secrets without native CLI login
    (data-source API keys and Watch Worker `admin key`) remain in the OS
    credential store under custody and are written as Worker secrets via `cf`
    without entering Host memory or model context; the Host-generated
    `inbox key` writes only its SHA-256 hash as a Worker secret via `cf`.

## Desktop one-button AI sign-in

Desktop Host bridge version 29 adds `agents.*`. The person signs in to an AI
with one button; the app never asks them to run a command.

- `agents.signInStart({ runtime })` runs that AI's own login program from the
  path the daemon's runtime read found (Claude Code `auth login --claudeai`,
  Codex `login`, agy `acp --login`), at most one per AI at a time. The Host
  reads only the program's output: the first sign-in link on the AI's origin
  list (`AGENT_SIGN_IN_ORIGINS`), a one-time code, and whether it asks for a
  pasted code. It never reads or stores the sign-in itself.
- Phases are `starting`, `waiting`, `verifying`, `signedIn`, `failed` and
  `cancelled`. `agents.signInSubmitCode` writes a code the browser showed to
  the program. `agents.signInCancel` stops it. A sign-in fails after 10
  minutes.
- `agents.view` lists each AI with its accounts. Account `null` is the
  account the AI's own app is signed in to; managed accounts (#2885) join
  behind the same calls.
- The renderer shows the link, the code and the link as a QR code, opens the
  link only when it is on the same origin list, and reads the runtimes again
  with `checkAuth` once a sign-in ends.

## Desktop Tools: import from the person's AIs

Desktop Host bridge version 29 adds `tools.scan` and `tools.import` (#2896).
Settings › Tools offers the skills and MCP servers the person already set up in
their own Claude and Codex, with one button.

- `tools.scan` reads, read-only, only user-wide places: skill folders under
  `<CLAUDE_CONFIG_DIR or ~/.claude>/skills` and `<CODEX_HOME or ~/.codex>/skills`,
  Claude's `.claude.json` `mcpServers` and Codex's `config.toml`
  `[mcp_servers]`. A project's own servers are not read. It never returns a
  server's environment values.
- A found tool is `importable` (a skill folder, or a local server without
  `env` whose program the Host finds), `added`, `needs_key` (a local server
  with `env`), `needs_program` (a local server whose program is not on this
  computer's `PATH`), `remote` (an HTTP server) or `unsupported`. An imported
  stdio server keeps the absolute path of its program. Bulk import skips
  `needs_key` and `remote` entries. For supported definitions the person can
  connect a tool individually from the scan or the catalog.
- Desktop bridge 31 adds `tools.connect({ key, revision })` (#2978). The Host
  rechecks the selected definition and verifies the connection before adding
  it. The matching `tools.cancelConnect({ key, revision })` can stop the
  pending operation before the registry commit. Linear uses remote MCP OAuth.
  Brave Search uses the local `@brave/brave-search-mcp-server` 2.2.0 program
  with an OS-managed key. The user chooses Bot access separately.
- `tools.import({ keys })` adds each importable tool through the same Settings
  skill and toolset controllers as a manual add, so the SDK verifies every
  folder and definition. A skill keeps its folder in place. The id is the
  name's logical form, or `<id>-<claude|codex>` when that id is taken.

## Desktop Tools: the catalog

Desktop Host bridge version 29 adds `tools.catalog` and `tools.add` (#2896).
Settings › Tools shows a catalog this repository maintains
(`src/host/tools/catalog.ts`), with Featured and New shelves, All / Added / Not
added, search and categories. The catalog shows no usage counts: it has none to
show.

- In addition to the connected tools above, the catalog offers skills that
  need no key or sign-in. A skill's files
  are either written in the catalog itself or pinned to one commit of a public
  GitHub repository, file by file, with each file's size and SHA-256.
- An entry also lists what it runs on this computer beyond its own files: the
  programs its steps call on `PATH` and the Python packages its scripts
  import. The Host checks the same `PATH` it supplies on new Bot and thread
  runs and checks packages by importing them in that Python. An existing
  LibreOffice in the system or user Applications folder on macOS or in
  Program Files on Windows also counts.
- `tools.catalog` lists every entry with its category, publisher, whether it
  is featured, the day it joined, and `added`, `addable` or `needs_program`
  with what is `missing`. A `needs_program` entry includes `install` with
  supported status and estimated download bytes by kind. `tools.add` refuses
  that entry with `catalog_needs_program`.
- `tools.add({ id })` downloads a pinned entry over HTTPS from
  `raw.githubusercontent.com`, refuses any file whose size or hash differs
  (`catalog_content_mismatch`) or that does not arrive
  (`catalog_download_failed`), and writes the folder under the Host's storage
  as `tools/catalog/<id>/<revision>`. It then adds that folder through the same
  Settings skill controller as a manual add (id `<id>`, or `<id>-app` when that
  id is taken). One add runs at a time; an entry already added is refused with
  `tool_already_added`.
- `tools.install({ id })` queues a card and returns immediately. The Host
  reuses programs that already satisfy the card and shares installed items
  across queued cards. It installs the missing dependencies, rechecks the
  card, then adds it through the same path as `tools.add`. The catalog shows
  queued, downloading, installing and failed progress. `tools.installCancel`
  cancels that card. Failed installs report a reason code.
- The `files` kind uses conda-forge and a digest-checked micromamba to supply
  the requested Python 3.12 packages, Node.js, Pandoc or Poppler in `tools/env`.
  Later installs reuse the package cache. The `libreoffice` kind installs a
  SHA-256-checked LibreOffice in `tools/libreoffice` on macOS and Windows. On
  Linux the Host can use `soffice` already on `PATH`. Installing LibreOffice
  from the catalog on Linux is unsupported.
- `tools.installed` lists app-managed kinds and their bytes on disk.
  `tools.uninstall({ kind })` removes that kind from the Host's storage. It
  answers `busy` while a catalog install or add runs and `in_use` while any
  Bot task runs, because a running task found those programs on its `PATH`
  when it started. Saved
  skills that depend on it stay in the library and their cards show missing
  programs if the computer has no other copy. These operations need no
  administrator password and leave the user's software installations alone.

## Desktop Host connection, usage, and permissions bridge (ADR-065)

Desktop Host bridge version 29 introduced `connect.*`, `usage.*`, and
`permissions.*`; current main uses `BRIDGE_VERSION` 32.
Activity cards expose `turnOrdinal` for threaded Turns. The Host reports
`undoability` on inline approvals and confirmation cards (#2847).
The public desktop Host has no product account adapter, inbound MCP catalog, or
product meter. Downstream Hosts supply those extensions through
`HostCompositionOptions`.

- Product account adapters own device authorization, relay protocol, and OS
  credential custody. Verification and billing links must use HTTPS and match
  an exact origin in the app's external-origin allowlist.
- A paired product's remote UI acts as the desktop owner after the product
  authenticates the account with 2FA and admits the client over its E2EE relay.
  The desktop Host owns state and execution. The adapter's optional
  `attachRemoteBridge(host, signal)` runs after the domains open. The Host
  aborts the attachment and awaits its cleanup and in-flight calls before
  closing the domains. Start fresh only calls the adapter to unpair.
  The adapter's bridge handle fails closed unless the adapter reports account
  state `connected`: calls, including completions of calls already in flight,
  return `method_failed`, and pushed `state`, `changed` and `draft` events are
  dropped. Local Host work continues.
- `RemoteBridgeHost` dispatches allow-listed methods to the desktop's own
  handlers. Calls use the Bot/thread's configured runtime and workspace under
  the ordinary runtime sandbox. The remote UI can answer confirmation cards
  and tool approvals, and select configured toolsets and skills through
  `bot.save`. Setup for accounts, tools, connectors, permissions, effects and
  local paths stays on the computer. A forbidden call returns
  `remote_method_forbidden` with a `setupHint` naming the local destination.
- Remote subscribers receive current Host state, change hints and live draft
  revisions for threads followed through `board.view`. The local shell/Host bridge
  uses the same `BRIDGE_VERSION`.
- Inbound MCP uses a dedicated loopback listener and per-key MCP sessions.
  The stdio role proxies to the same listener using `BYOK_INBOUND_MCP_KEY`.
  The Host returns a key once and stores a salted digest. Revocation closes
  the key's sessions. The newest 500 calls retain only the defined metadata
  columns. The Host store owns both tables.
- Usage reads quota through the runtime adapter and passes validated product
  meter rows to the renderer. The Turn sink reads SDK device terminal evidence
  during K8 projection delivery. Sinks deduplicate retries by task ID.
- Reserved product toolsets are read-only bridge rows. `permissions.view`
  returns the revision, locked product toolsets and current per-tool decisions.
  `permissions.setToolDecision` atomically stores owner overrides in
  `host/permissions.json` (schema 3). The daemon resolves MCP tool rules for
  each offer using those decisions and the Bot's selected toolsets. Tool
  approvals use the ordinary owner approval path.
- [#2938](https://github.com/aimpact-inc/byok-sdk/issues/2938) removed request
  origin from K8 input, batching, Turn projections, offer admission and usage
  reports. K8 ledger format 10, hosted scope version 9 and switch export
  version 5 reject previous formats under ADR-057's zero-migrator policy.

## K8 model profiles and provider selection (ADR-064)

[ADR-064](adr/ADR-0064-model-profiles-and-provider-selection.md) defines model
profiles, the Host provider whitelist, hourly quota reads and coordinator
provider selection without hardcoding any provider in the SDK or Host.

- **Whitelist = enabled Host `models` templates.** The provider whitelist for
  worker threads is the set of enabled entries in the Host `models` template
  table (`Record<string, BotExecutionTemplate>`). `open_thread.provider` and
  `retarget_thread.provider` name keys from that table. When no usable executor
  template is enabled, `main`'s provider enum is empty and the UI prompts the
  user to enable a provider in Settings.
- **Built-in logical model profiles.** `@byok-sdk/protocol` ships a read-only
  pure-data catalog (`MODEL_PROFILES`, merged via `mergeModelProfile`) keyed by
  logical model `id`, carrying `family` (`anthropic` | `google` | `openai` |
  `zhipu` | `deepseek`), `quotaAccount` (`claude` | `chatgpt` | `agy_gemini` |
  `agy_other` | `antigravity_acp` | `api_key`), per-runtime `routes`
  (`runtimeId`, native `model`, optional `effort`), `tier` (`fast` | `deep`), a
  closed `capabilities` subset (`coding`, `frontend`, `vision`, `long_context`,
  `reasoning`, `tool_reliability`), `relativeSpeed`, `relativeCost` and
  `bestFor`. Host templates link to a profile via optional `logicalModelId`.
  Templates pointing outside the built-in catalog default to `unclassified` and
  stay excluded from `main`'s enum until the user assigns a `tier` and
  capability tags in Settings (no SDK release required).
- **User preferences stored as overlays.** Host persists only deltas
  (`ProviderConfiguration` / `ProviderSettings` / `ModelProfileOverlay`, updated
  via `BotCollaboration.setProviderConfiguration`) over the built-in catalog:
  enable toggles, priority order, `tier` overrides, `addCapabilities` /
  `removeCapabilities`, custom `note`, new-model classifications and manual
  unavailability flags (notably for API-key models without quota windows).
  App-level defaults live in `Settings › Providers` and Bot-level overrides live
  in Edit Bot. When constructing `main`'s ContextPack, Host merges built-in
  profiles with user overlays and labels provenance (SDK built-in vs user
  preference).
- **Available enumeration, selection and re-validation.** On each `main` Turn
  offer, Host enumerates at most `PROVIDER_ENUM_MAX = 16` currently available
  templates (truncated by user priority order above 16 so 16 providers plus 16
  thread summaries fit within `RESULT_SCHEMA_MAX_BYTES = 32 KiB`). Runtime
  introspection comes through `BotRuntimeAccess` (`describe`, `turnAdmitted`,
  optional `accounts`, optional `accountUsage`, optional `pinReaderSessions`). Templates are
  excluded when disabled, `unclassified`, unauthenticated/unpaired
  (`reauth_required` / `unavailable`), `exhausted`, manually marked unavailable,
  failing `turnAdmitted(template)`, or backed by an adapter without
  `readerResourceFolders: true`, `capabilities.resume: true` and
  `!capabilities.durableLane` (excluding durable Pi, dsh, Grok, Cursor and
  OpenCode v2). ContextPack provides a compact summary per option (template key,
  logical model id, merged tier/tags/`bestFor`/user note with provenance,
  sanitized quota state + read timestamp + known `resetsAt`, active thread count
  and user priority rank). `open_thread` and `retarget_thread` require
  `provider` and non-blank `reason` (≤ 80 code points), displayed on the thread
  card; user order is advisory. At `applyOutcome`, Host re-checks availability
  and refuses unavailable choices with `provider_unavailable` without silently
  substituting another provider. Threads not opened by `open_thread`
  (`routine`, `watch`, and `owner` when `provider` is omitted)
  select the first entry of the Bot's effective available enum by user priority
  order and can be changed later with `retarget_thread`.
  `BotCollaboration.threadProviders(botId)` reads, without the 16-entry cut,
  the same list `open_thread` checks an owner's pin against, in binding order.
  The desktop Host's `board.view` carries it for the selected Bot as
  `bot.threadProviders: { key, label }[]`, plus `providerLabels` for every
  model key it lists. Remote and phone clients pin from it through
  `thread.open` and label `ThreadSummary.provider` and
  `provider_exhausted.provider` without raw keys (#3270).
- **Native CLI defaults.** For a confirmed non-subscription default sign-in,
  the desktop Host offers the runtime-named `device-default` template it uses
  for main. It carries no built-in model classification or subscription quota
  window and goes through the same whitelist, runtime and exhaustion checks.
  Model-specific subscription routes can still use managed accounts with quota.
  The owner's thread status displays a plain admission decline reason when the
  device supplied one.
- **Hourly quota tracking and runtime exhaustion.** Host polls each account of
  each enabled subscription runtime once per hour through
  `BotRuntimeAccess.accountUsage` (per-account pools: see Runtime accounts)
  (calling `RuntimeAdapter.accountUsage()` directly or over the daemon
  `runtime.usage` / `requestRuntimeUsage` control path; no separate quota
  reader). Only sanitized quota summaries (availability/exhaustion, window
  ratio, `resetsAt`, read timestamp) enter ContextPack; private account fields
  (`email`, `displayName`, `plan`, credentials) never enter model context or
  ledger. `rateLimited === true` or `usedRatio >= 1` marks `exhausted` until
  `resetsAt` (or the next hourly poll); `reauth_required` / `unavailable`
  excludes the template; `unsupported` (API-key models) stays eligible without a
  quota window. K8 `SyncFacts` carries structured
  `failure: { class, resetsAt?, scope? }`: a Turn failing with
  `failure.class === 'quota'` immediately marks that provider `exhausted` on the
  account it ran on (and every same-device subscription template of the same
  runtime on that account when `scope === 'account'`) until `resetsAt` or the
  next clock hour (also for
  unpolled `api_key`/`unsupported` templates; clearable via
  `BotCollaboration.clearProviderExhaustion`), puts the thread into
  `needs_you (provider_exhausted)` and reports to `main`, which can call
  `retarget_thread` so the next Turn starts fresh with `threadDigest`.
- **Coordinator (`main`) model.** Use the first configured Host `models` key
  in this order: Bot override, App default, the Bot's own `model`. The selected
  adapter must declare `RuntimeAdapterDescriptor.coordinator`
  (`'tools-off'` on Claude Code, ordinary Pi and Codex; `'prompt-only'` on agy,
  runtime enforcement tracked in `#2874`). The Host checks capability at
  configuration and at Turn freeze when runtime descriptors are available.
  Hosted scopes without descriptors rely on device admission. K8 records a
  `coordinator_unsupported` decline as `blocked` with `Unavailable coordinator runtime`.

## K8 confirmation card connector (ADR-058 D2)

Per-tool `ask` approvals (ADR-058 D1) and confirmed `confirmable_action` cards
(Watch management branches, Cloudflare write cards, `send_message`, etc.) share
this single confirmation card surface. Confirmed `confirmable_action` cards
reach the Host connector in two steps, so an external effect of unknown length
never holds the K8 pass ([ADR-058](adr/ADR-0058-external-effect-tools.md) D2, #2720).

- A local Host can provide `connector.validateDraft(action, draft)` (#2837).
  K8 calls it synchronously after checking the frozen schema and before
  creating or projecting the card. A returned reason rejects the action and
  goes into the Bot's next Turn on the same thread.
- Each `ConfirmableSpec` carries a required `runDeadlineMs`, 1 second to 15
  minutes. It is Host policy and never enters the frozen schema. The default
  `send_message` branch runs for at most 30 seconds. K8's own `watch_*`
  branches ([K8 watches](#k8-watches-adr-059)) run for 60 seconds
  (`WATCH_RUN_DEADLINE_MS`), and a watch card's successful `settleCard` writes
  its watch row in the same transaction.
- The Host claims a confirmed card's one connector start in a ledger write
  (`Card.run.deadlineAt` is the claim time plus the branch's `runDeadlineMs`),
  then calls `connector.start(card, signal)` outside that write and outside the
  Host queue. `start` returns within `connectorStartTimeoutMs` (default 5
  seconds) once it has taken the card over; a throw fails the card with its
  error.
- The connector reports the effect's end with the Host's `settleCard(cardId,
  { result } | { error })`. One write transaction commits it, and the next sync
  adds the `action_result` Turn under the root of the card's Turn.
- The owner's `cancelCard(cardId)` (keyless `cancel_card` command) ends a
  running card. A confirmed card that has not started fails with no start.
- A running card ends with `CONNECTOR_OUTCOME_UNKNOWN` and a `runEnd` of
  `deadline`, `cancelled`, `start_timeout` or, on the local Host, `restart`:
  the first pass of a new Host process ends every running card it did not
  start, because the effects process ended with the old one. The start signal
  aborts at each end. A settle after any end, or at or after the deadline, is
  refused with `card_not_running`.
- A running card makes its thread `working` (`{ kind: 'action', cardId }`), and
  `closeThread` ends it as `cancelled` like `cancelCard`; the closed thread
  starts no `action_result` Turn for it.
- A card starts at most once; no exactly-once external effect is claimed. The
  synchronous `connector(id, action, draft, signal)` contract and
  `connectorTimeoutMs` are removed in the local Host and the hosted example.
- Card run records persist under the current K8 ledger format (`K8_FORMAT = 11`)
  and hosted example store (`STORE_VERSION = 10`); earlier formats fail closed at
  open with no migrator.
- The local Host replaces its outcome offer at run time with
  `setOffer(offer)` (#2714), for example when the owner connects or disconnects
  an external connector. It checks the offer as the
  constructor does and refuses a bad one with no change. The offer applies to
  Turns frozen after it; a frozen schema never changes. A card claims its run
  deadline from the current offer, so a confirmed card whose action the offer
  no longer has fails with no start.
- `BotOptions.draftChoices(botId)` (#2714, #3021) allows a Host to supply per-Bot
  dynamic string `enum` choices on top-level `confirmable_action` draft
  properties when a Turn's outcome schema freezes. A choice names an offered
  action and either a top-level string `enum` property (replacing `enum`) or a
  top-level `type: 'array'` property whose `items` is a string `enum`
  (replacing `items.enum`; an empty list `[]` is allowed when the array has no
  positive `minItems` and narrows it to `maxItems: 0`), with 1 to 16
  (`DRAFT_CHOICE_VALUES_MAX`, or 0 to 16 for an optional-empty array) distinct
  strings of 1 to 64 characters (`applyDraftChoices`); anything else is a Host
  error that fails the pass. The frozen schema is composed with the choices, so
  a draft over its 16 KiB cap is a Host error too, and a schema over budget
  blocks its Turn with `schema_over_budget` as before. The hosted example passes
  no choices.

## K8 Bot dreaming (#1475)

A dream is a background writer task (sharing the single-writer Agent home with
`main` and persona projection) that checks and tidies an Agent's memory
against the turns a Host holds across all threads of the Bot, keeping forwarded
messages and Bot replies marked as data rather than owner instructions
(ADR-057 D7). [ADR-049](adr/ADR-0049-host-owned-bot-dreaming.md)
records the decision, and the
[K8 README](../packages/bot-collaboration/README.md#dreaming-1475) holds the
operating details.

Dreaming belongs to the Host layer. The SDK schedules nothing, stores no history
and adds no wire field. `@byok-sdk/protocol` exports the pure function
`buildDreamInstruction`, and a Host calls it on its own data and offers the text
as a fresh task.

K8 Bots dream by default. `BotCollaboration` gives each unarchived Bot with a
usable template a daily routine, at 03:00 in `dreaming.timeZone`, or in the
process's local zone when the routine is created. `dreaming: false` turns dreaming
off for the whole Host. A routine runs only when the Bot completed a Turn since
its last successful dream. The first dream window starts when dreaming was set
up for the Bot; older Turns of an upgraded ledger still go into its pack. The pack
holds whole Turns, oldest first, as many as fit; the dream's mark advances only
through them, and the rest wait for the next dream. Only an oldest Turn over the
room by itself is cut. Each Turn carries the time it ended, taken from `endedAt`; a
history row without one stays undated, and the dream may not infer its day. The
instruction asks the dream to date the facts it writes,
keep a replaced value under a `Changed` heading while a later task might meet it,
never let older evidence override a fact dated later, and fix broken links last.

A dream runs on the Bot's own device, because its memory home is there. Its
template is the first name in `dreaming.models` that exists and is on that device,
else the Bot's own template. When neither exists, K8 skips that occurrence and
records `model_unavailable`. Only the list decides what is cheap: K8 infers nothing
from a runtime name. `snapshot().dreams` records the outcome, the template and
whether it was a fallback. `nextDream(botId)` gives when the Bot's next occurrence
is due (the reserved slot of its open dream routine), or `undefined` while it has
none; that occurrence dreams only if the Bot finished a Turn since its last dream.

A dream is a fresh writer with `agentMemory: 'none'` and no `agentMemoryCommit`, on
every platform. It is the write task that
[protocol.md §2.2](protocol.md#22-task-free-agent-home-projection) names as the
repair of a home over its memory limits. It is not a `homeAccess` task, so its cwd
is the Bot's home and `MEMORY.md` and `notes/` in the instruction resolve from the
cwd. In `none` mode the device injects no `MEMORY.md` and no memory guidance. Its
writes have no rollback, so the instruction orders each step to leave usable
memory.

K8's occurrence hook `bot-dream` records the occurrence, and the K8 sync skips it
or promotes it into the Bot's FIFO. K4 owns the FIFO position, supersede and
deadline. User input goes ahead of a dream that has not been claimed by its
device, and a running dream is not interrupted, so that input waits at most
`maxDurationMs` (#2334):

- A Turn that is not autonomous (any source other than `thread_open`,
  `thread_message`, `forward`, `routine` and `watch`)
  and freezes while its Bot has a submitted dream waits `maxDurationMs` of that
  dream's offer plus the usual 5 minutes. Without a submitted dream it waits
  the usual 5 minutes. The wait is frozen with the Turn's intent.
- While a submitted dream has no observed claim and its Bot has a Turn that is
  not autonomous and is queued or frozen (`processing`), the Host asks the SDK to cancel the dream task only if
  no device has claimed it, in one step against the claim. If the cancel wins,
  the dream's intent concludes `cancelled` and `snapshot().dreams` records
  outcome `cancelled` with reason `user_input`, read from the cancellation that
  the stored attempt carries. If the claim wins, the dream runs on and is not
  interrupted. A Turn whose intent has concluded still reads `processing` until
  the next sync records it, so in that window an unclaimed dream can yield to
  input that has already finished. Its only cost is one dream deferred to the
  next occurrence, counted in `userInputCancels`; claimed work is never
  affected.
- A yielded dream's occurrence is concluded. The next routine occurrence (the
  next 03:00) dreams over the same window, because `since` is not advanced.
- `userInputCancels` on the Bot's dream record counts the dreams in a row that
  ended with reason `user_input`. Any other outcome clears it. It is visible
  only: nothing enforces a limit on it.

The hosted example runs the same dreaming rules through K8 package exports
(#1516). Each scope's Host config controls `dreaming`, on by default. Its scope
transaction persists the occurrence and promotion; a later sync records the
intent conclusion, advancing the mark only on success. An open dream retains
its compaction veto until that result syncs. H also uses K8's `userFirst` rule
and autonomous intent set for queued, never-submitted work; device slot
reservation remains outside this hosted change. Dreaming from device-native
sessions is a separate workstream.

## Dynamic report layout (#2704, #3216)

`@byok-sdk/protocol/report-layout` is the layout layer (L1) of multi-block
reports, `dynamic_report.v2`. It is the only definition: Hosts import the
subpath and keep no copy or re-export. It depends only on zod, knows no
component, product or field name, and imports no other protocol module.
[ADR-056](adr/ADR-0056-desktop-dynamic-reports.md) records the rationale and
how the desktop app uses it. Since #2975 the admitted surface, its number and
text checks, block attempts and retries, and the summary envelope belong to
gen-ui's Host entry (`@aimpact-inc/gen-ui-host`,
[ADR-068](adr/ADR-0068-gen-ui-a2ui.md)); L1 keeps the spec, its structural
validator, element-ID patch operations and the translation of a spec into an
A2UI report surface.

**What L1 defines.**

- The spec (`reportLayoutSpec`): `schemaVersion: "dynamic_report.v2"`, a
  `root` id, a flat `elements` list and a `sources` list (zero sources are
  allowed for pure narrative reports). Elements are the containers
  `report_root`, `section`, `grid`, `tabs` and `tab_panel`, and the leaves
  `narrative`, `callout` (markdown with optional `citations` of source ids),
  `data_block` (mounts one `sourceId`), `table` (mounts one `sourceId` with
  ordered `columns` keys and optional `title` / `emphasis`; never model-filled
  rows), and `filter_bar`. Every object is closed. A `sourceId` that two
  elements mount is refused as `duplicate_source_id`. `dynamic_report.v1` is
  refused by schema validation at `/schemaVersion` (no runtime compatibility shim).
- Filters (#2798): at most one `filter_bar`, a direct child of the root, holds
  1 to 3 filters `{ id, label, options (2 to 8 { value, label }), defaultValue }`.
  `section`, `grid`, `tabs`, `narrative`, `callout`, `data_block` and `table`
  may take `visibleWhen: { filter, in }`: the element shows while that filter
  has one of those values and its parent shows (`visibleReportElements`, the
  one rule for the validator and every reader). A reader starts from
  `defaultReportFilterSelection`, filters on its own and never tells the Host;
  a hidden element keeps its sources. No combination of filter values may leave
  a shown container without a shown child (`filter_empty_container`).
- Sources: `{ sourceId, kind, binding }`. `sourceId` matches
  `s_[a-z0-9_]{1,46}` and is fixed once the report is accepted. `kind` and
  `binding` are opaque to L1.
- The translation (`translateReportSpec(spec, sourceComponent)`): the one
  deterministic projection of a spec into an A2UI component list and a binding
  table, with the host's explicit catalog component for each mounted source
  (such as `aimpact-inc/byok/data/v1#DataTable` for `table` elements, or an
  optional domain catalog component for `data_block`). It also returns
  `sources` (each component id to the spec member it draws) and `fields` (each
  model text a component shows, such as `title`, `text` or `tabs/0/title`, to
  its spec member), so a host points every refusal into the model's arguments.
  A report title, section heading, tab label and callout title draw as
  component props; a subtitle or section description draws as a `Narrative`
  without citations.

**Limits** (`REPORT_LIMITS`): 40 elements, depth 4, 8 sources, 4 attempts per
source, 16 KiB spec, 64 KiB admitted item, 3 filters of 8 options, 16
operations per patch, and 16 KiB per patch. Bytes are UTF-8 bytes of
`JSON.stringify`. A host passes the item, attempt and source limits to gen-ui's
report policy.

**Errors.** Report-level codes are the closed list `REPORT_ERROR_CODES`:

| Code | Detail |
| --- | --- |
| `REPORT_SPEC_INVALID` | `{ field, rule }`; `rule` is one of `REPORT_SPEC_RULES` and `field` is a path such as `elements[5].props.markdown`. Rule `schema` has `issues` in place of `field`: every field the schema refuses, each `{ pointer, problem, expected? }` (see below), where `pointer` is an RFC 6901 JSON Pointer such as `/elements/5/props/citations` |
| `REPORT_NARRATIVE_UNSUPPORTED_NUMBER` | a number in model text that no source the text may draw on shows; the host's issue points at that text's field |
| `REPORT_PAYLOAD_LIMIT` | the admitted item exceeds `maxPayloadBytes` |
| `REPORT_NO_READY_BLOCK` | a report with sources has no ready source with data |
| `REPORT_PATCH_INVALID` | `{ rule, opIndex }`; `rule` is one of `REPORT_PATCH_RULES`. `schema` returns `issues` in place of `opIndex`, and `patch_bytes` uses `opIndex: -1` |
| `REPORT_REV_CONFLICT` | `{ expectedRev, currentRev }`; the submitted `baseRev` differs from the stored revision |

`validateReportLayout(input)` checks spec bytes, schema version, the schema,
the tree, nesting, filters, source references, duplicate table columns, and raw
HTML, in that order, and returns the first failing rule. Every rule but
`schema` names one field. A `schema` failure lists every field the schema
refuses, in schema order, so the model fixes them in one call: `problem` is one
of `REPORT_SCHEMA_PROBLEMS` (`missing` for an absent required field, `unknown`
for a field the object does not have, one issue per field, or `type`, `value`,
`format`, `too_small`, `too_big` for a present field), and `expected` says what
the schema takes there (`array`, `"primary" | "compact"`, `at most 80
characters`; absent for `unknown`). A Host passes the list on; the desktop
Host returns one issue per field, up to its tool-failure issue limit.

**Numbers and text.** gen-ui checks every model text of the translated
surface against the evidence of bound snapshots, with the comparator and the
per-component adapters the host configures (core desktop uses the built-in
Host-bound `aimpact-inc/byok/data/v1#DataTable` catalog with zero `fin-ui`;
finance apps opt in via `finance-assembly`). A `narrative` or `callout` may
show only numbers that a source it cites shows, and may cite only sources with
data; pure narrative reports (`sources: []`) pass when they contain no unbacked
figures and refuse any numeric claim. The report title, section headings and
filter labels may show a number that any source with data shows. A subtitle or
section description draws as a `Narrative` without citations and may show no
figure. Text a filter hides is checked like text it shows. Identifier tokens
(such as `CTR-1001`) are exempt only by exact boundary-checked match against
Host-typed `identifier` columns of bound cited snapshots (and security codes
only from optional domain subject adapters), never via global hyphen regexes or
model-written props. The host's `checkText` refuses a forbidden term as
`REPORT_SPEC_INVALID` with rule `forbidden_term` and never repeats it; the
desktop app refuses credential shapes (`redactSecrets`).

**Retries.** A retry names a source's component. gen-ui answers
`unknown_block`, `block_ready` or `attempt_limit` from the stored record
alone; otherwise the host re-runs the source's binding and gen-ui records the
attempt, whatever its outcome, and writes the next rev. Only binding state
changes: the spec and every component stay byte-identical. The model is not
called and no Turn opens.

### Report patches (#2798, #3216)

[ADR-062](adr/ADR-0062-report-patches.md) and #3216 define the closed
element-ID patch grammar. `reportPatchInput` accepts `{ reportId, baseRev, ops }`.
Legacy JSON Pointer path operations are refused (`REPORT_PATCH_INVALID`).
Supported operations address stable IDs:

- `add_element`: `{ op: "add_element", parentId, index?, element }`
- `update_element`: `{ op: "update_element", elementId, props?, visibleWhen? }`
  (shallow partial merge on `props`; `null` clears an optional prop or
  `visibleWhen`; `sourceId` is immutable)
- `remove_element`: `{ op: "remove_element", elementId }` (cannot remove root)
- `set_children`: `{ op: "set_children", elementId, children }`
- `add_source`: `{ op: "add_source", source }`
- `remove_source`: `{ op: "remove_source", sourceId }` (a removed `sourceId`
  cannot be reused in the same patch)

The root, element ids and types, existing source declarations, a mounted
element's `sourceId`, and Host-owned attempt records are immutable. A patch has
at most 16 operations and 16 KiB.

A Host calls `parseReportPatch` before looking up the report. In the write
transaction it checks visibility, any quotas and the revision before applying
the ops. `applyReportSpecPatch` copies the spec and applies ops in order,
returning an unvalidated candidate. Pass it through `validateReportLayout`,
re-translate it and submit the surface as gen-ui's edit at `baseRev`; gen-ui
checks all text again, including unchanged text that may have lost its
evidence, keeps retained blocks' bindings and attempts, and refuses a report
left with no ready block. The validator checks filter ids and option values
and requires every visible container to have a visible content child under
every filter selection. When clearing conditions over several patches, clear
descendants before their container so each revision meets that rule. An
accepted patch increments the same revision used by single-block retry. A
refusal leaves the stored state untouched.

The desktop tools use the same Bot, thread and clear boundary.
`compose_report` and `patch_report` return `{ id, rev }`.
With `reportId`, `read_report` returns `{ id, rev, spec, blocks: [{ blockId, status, attempts }] }`,
with counts for `attempts`. After a revision conflict, read the current report
before patching again. `REPORT_NOT_FOUND` points the caller to report discovery.

On the desktop Host, omit `reportId` to discover reports in the calling
Turn's thread. Both `{}` and omitted MCP `arguments` list reports. Explicit
MCP `arguments: null` is invalid. The list always returns
`{ reports: [{ id, rev, title, layout, subjects, blockCount, readyBlockCount, degradedBlockCount }], truncated }`.
It contains up to 20 visible reports, ordered by transcript anchor and then
numeric report id, both descending. `truncated` is true when more visible
reports exist. Each summary reflects the current revision and block statuses.

The desktop Host accepts up to four successful patches per Turn and accepts
model patches while the report's revision is below 100. Single-block retry
uses the existing per-block attempt limit.

The golden fixtures (layouts, one invalid case per structural rule, and patches) are published as
`@byok-sdk/protocol/report-layout/testing`
(`packages/protocol/src/report-layout-testing.ts`). It is the only copy: every
L1 host, including downstream ones, imports it and runs it unchanged rather
than keeping its own. It is for test use only: import it from test code,
never from runtime code. No runtime entry imports it, so it never reaches a
runtime bundle, and `report-layout-testing-boundary.test.ts` fails if any
workspace runtime source imports it. A downstream that resolves
`@byok-sdk/protocol` only for tests should declare it in `devDependencies`;
one that already depends on it at runtime needs nothing extra. The
provider-facing JSON Schemas are the goldens `report-layout.schema.json` and
`report-patch.schema.json` in `packages/protocol/src/__tests__/golden/`.

### Desktop generative UI on gen-ui (#2975)

The desktop Host admits, stores and projects widgets and reports as gen-ui
items (`HostSurfaceItem`, [ADR-068](adr/ADR-0068-gen-ui-a2ui.md)); the NSH
renderer draws the A2UI surfaces gen-ui projects for its catalogs.

- **Tools.** The model keeps the four tools `render_widget`,
  `compose_report`, `patch_report` and `read_report` with their names,
  results and error codes (ADR-068 O1 (b)). Each tool's translator sits beside
  its argument schema: `render_widget` in the desktop Host, the report tools in
  `@byok-sdk/protocol/report-layout`. One table maps gen-ui admission codes to
  the tool codes; a code a translator never lets through fails closed. The
  `render_widget` argument shapes carry only what the installed catalogs draw:
  a form field is a preset `select` (a yes/no question is a two-option
  select, and there is no `toggle` or typed input), a choice has no `min` or
  `max`, model-written table cells, `total` and metric `delta`/`vs` draw as
  text, and a base widget's `code` and `asOf` draw as its caption. Verified
  figures belong to fin-ui snapshot components bound to data tool results.
  CI admits every widget and report fixture under the live item config.
- **Finance bindings** ([#3147](https://github.com/aimpact-inc/byok-sdk/issues/3147)).
  A direct data tool must match the Host's declared producer by frozen toolset ID,
  server and tool. A unique observation uses the original reference. When several
  calls match, `SNAPSHOT_REF_AMBIGUOUS` lists task-local IDs of eligible results in
  request order. Retry `render_widget` with the chosen `snapshotRef.snapshotId`.
  The Host checks the original reference and result again and discards the ID
  before storage. A missing or invalid selection never chooses the latest result.
  For Host-bound finance time-series components (`price_chart`, `price_trend`,
  `relative_trend`, `financial_trend`, `statement_chart`), `own_binding` title
  checks admit an unsigned bare integer period count only when it equals the
  bound snapshot's series length, carries no currency prefix, and uses a period
  unit matching the snapshot's verified date cadence (and `periodType` for
  `statement_chart`), failing closed when cadence is ambiguous
  ([#3148](https://github.com/aimpact-inc/byok-sdk/issues/3148)). Cited report
  narratives and callouts remain unchanged; the `render_widget` tool description
  continues steering titles away from unverified or approximate period counts.
- **Store.** `store.sqlite` is schema 18: each `widgets` and `reports` row
  holds a gen-ui item record (`HostItemRecord`), and a report row also holds
  its spec. A schema-17 store migrates once at open; every earlier schema is
  refused unchanged. For the 0.52.0 desktop store (schema 15), back up
  with the old app first. Explicit **Start fresh** moves the old state
  aside, including saved permissions, and starts directly on schema 18.
  Reconnect the account and review permissions again. This path does not
  import conversations or require an intermediate schema-17 install.
  A schema-17 Notion or CLI receipt table with rows but no saved revision
  causes precheck and open to refuse the upgrade. Losing a remote ID can
  turn the next update into a second create. Keep the previous installation
  and reconcile its receipts first.
  The migration reads the schema-17 file through a snapshot
  copy, writes schema 18 to a temp file and renames it atomically, keeping the
  schema-17 file as `<store>.schema17`. For stores with topics, the first
  conversation open imports retained K8 answers, card decisions, answer
  roots and resolved tool approvals before recovery. This preserves existing
  decision IDs and leaves expired history absent. The import commits the
  rows and clears its pending marker in one transaction. A failed read
  leaves the import pending for the next open. Later reads use the stored
  decisions alone.
  Each widget and report row is built under the live item
  config, the one the Host admits and reads with (number check and `checkText`
  included), and read back with `restore()`; the stored rev is kept. Removed
  fields are dropped (a choice's `min` and `max`), a `toggle` field becomes a
  required yes/no select, and a progress widget with no `value` becomes a
  partial `Status`. A widget row with no faithful form under that config, for
  any reason, becomes a card holding only the standard `UpgradeRequired`, with
  no actions; a finance card whose snapshot fin-ui 0.3.0 no longer accepts (in
  practice a missing `subject`) keeps its title and a caption of its old `code`
  and `asOf` above it when those still pass. A report block without one ready
  attempt pinning a finance copy, whose copy fin-ui no longer accepts, or whose
  own component or a citation of it admission refuses (a schema-17 narrative
  could cite a degraded block) becomes `UpgradeRequired` in place, and
  narratives stop citing it. A subject is never filled from `code`. A report
  that gen-ui still does not admit once its blocks are placeholders (no ready
  block left, a narrative or callout number the live check refuses, a title
  `checkText` refuses) is not written to schema 18, nor are its save receipts
  (`artifact_saves`, `notion_saves` and `cli_artifact_saves` rows naming
  `r<id>`); the Host logs one line per such report with its id and the rule,
  and the precheck accepts the store. Every such row stays in
  `<store>.schema17`. Only an explicit rejection from gen-ui, or one block
  mounted by two data blocks (`duplicate_block_id`, which schema 17
  allowed), omits a report; both are logged the same way. An
  unexpected exception during report conversion aborts the migration before
  the checkpoint.
  The store is refused (`host_store_migration_refused`,
  naming the row and rule) for a structural error: a row that is not a
  schema-17 row, or a report spec the layout check refuses for any other rule;
  and for a checkpoint
  that another connection keeps busy, and damage to the store itself: a
  table schema 17 does not have, foreign keys or the copy. Other tables copy
  by column name; a table or a column with a default that joined schema 17
  after the store was written starts empty or at that default. A refusal
  before the checkpoint leaves
  the schema-17 files byte-identical; after it, the store still holds the same
  schema-17 data.
- **Report authority.** A report's `spec` column is its one layout
  authority. Its record's components are the deterministic translation of
  that spec, with a migrated report's `UpgradeRequired` blocks put back after
  each translation, plus gen-ui's own state (rev, reader state, bindings and
  attempts). Only four writes touch a record: compose, a patch (spec patch,
  re-translate, gen-ui edit), a retry (binding state only) and the one-shot
  migration.
- **Projection.** `board.view` lists a widget as `{ kind, key, rev,
  component, surface, actions, acceptedActions?, folded }`, where `component`
  is the `render_widget` component it was written with and `surface` is `null`
  for a stored widget that no longer restores, and a report as
  `{ kind, key, rev, title, layout, subjects, envelope, folded }`, where
  `envelope` is gen-ui's summary envelope, or `null` for a stored report that
  no longer restores. `thread.report` answers `{ rev, surface, spec, summary,
  items }`, where `summary` is the block counts and `asOf` of gen-ui's summary
  envelope and `items` holds one `<bindingName>@<digest>` reference per bound
  block whose latest attempt is ready; `thread.retryReportBlock` takes
  `{ botId, itemKey, componentId }`. A surface is projected for the
  renderer's catalogs: an unknown item catalog answers `upgrade_required`,
  and an unknown single domain block draws as `UpgradeRequired` in place. The
  phone projection drops every surface and action table.
- **Sharing (ADR-0090 D7).** A report's ↗ menu opens its read-only page (the
  print page without the print dialog) in the default browser on the device;
  nothing is uploaded. A fork may supply `ReportExtensions.share`
  (`destination`, `targets` of `link` and `phone`, and `share`), which receives
  only `{ title, rev, html }` and answers an `https:` address. The desktop-only
  `thread.shareOffer` answers `{ destination, targets }` (none by default), and
  `thread.share` takes `{ botId, itemKey, rev, target, title, html }` after the
  owner confirmed a dialog naming the destination and the page's size; a
  changed rev, a target not offered or a page over 4 MiB is `invalid_params`.

## Desktop web page artifacts (#3039, ADR-0070)

Free-form interactive HTML pages and mini-apps authored by a Bot are kept
separate from A2UI widgets and reports (`examples/desktop-bot-app/src/pages/`
and `src/host/pages/`). Pages carry an AI-generated/unverified notice and never
enter the Host-bound report catalog or cite report blocks; verified figures
stay on widgets and reports.

- **Reserved MCP toolset (`byok-desktop-pages`).** Registered through
  `hostReservedToolsets` with its own stdio MCP server command
  (`byok-desktop-pages-mcp`) and task-assertion audience (`byok-desktop-pages`).
  Per-tool rules classify `read_page` as `read` and `create_page` and
  `update_page` as `write` with `allow`, so a Bot's `main` thread can only read
  pages while worker threads create and edit them.
  - `create_page({ title, html })` creates a new page and returns `{ pageId, version: 1 }`.
  - `update_page({ pageId, baseVersion, edits | html, note? })` requires either
    `edits` (an array of `{ find, replace }` pairs where each `find` matches
    exactly once in `baseVersion`, with no overlapping matches) or full
    replacement `html`, never both or neither. Stale `baseVersion` fails
    closed with `PAGE_VERSION_CONFLICT` and
    `currentVersion`. Returns `{ pageId, version }`.
  - `read_page({ pageId? })` returns the current HTML, version, title, and
    `text/html;profile=mcp-app` MIME type for `pageId`, or lists the calling
    Bot's pages (`pageId`, `title`, `version`) when omitted.
  - The model channel refuses unknown properties (including `_meta.ui.csp` and
    `_meta.ui.permissions`); every page runs under the Host's fixed shell CSP.
- **Claude's native mode (#3384, ADR-0070 D8).** In a thread Turn that Claude
  runs on a claude.ai subscription, the Host passes
  `DaemonOfferOptions.nativeArtifacts` and Claude publishes with its own
  `Artifact` tool. The page goes to the user's claude.ai account, and the Host
  saves the same HTML as a page version, so every model can edit it with the
  toolset above.
  - Only one self-contained `.html` file per publish. Artifact types, extra
    files, custom thumbnails and one-step edits are refused.
  - Where the mode does not apply (another login, or the Bot's `main`), Claude
    is denied the built-in artifact tools. Connectors and MCP servers that the
    user adds to Claude are outside this rule.
  - The Host decides before the publish: a page over the limits below, or one
    with a script `src`, is refused and never leaves the device. A task
    publishes one page at a time, so each decision counts the previous save. The
    task's own tool authorization decides first. Claude uploads the file itself
    right after the decision; a change in that moment is not seen by the Host.
  - A publish to an address the Bot already has adds a version to that page, or
    starts a new page when that one has 50 versions.
    The address is kept beside the version files, and `read_page` returns it as
    `artifactUrl`. `update_page` changes only the local page.
- **Limits (fail closed with distinct error codes).**
  - Single version HTML: at most **512 KiB** UTF-8 (`PAGE_TOO_LARGE`), leaving
    JSON-escaping headroom under the 1 MiB MCP stdio frame limit.
  - Versions per page: at most **50** (`PAGE_VERSION_LIMIT`).
  - Pages per Bot: at most **100** (`PAGE_COUNT_LIMIT`).
  - Total stored shell bytes per Bot: at most **50 MiB** (`PAGE_STORAGE_LIMIT`),
    bounding pre-update Host snapshots.
  - Page writes per Turn (`create_page` + `update_page`): at most **4**
    (`PAGE_TURN_LIMIT`).
- **Storage and transcript projection.** `store.sqlite` (schema 18; see the
  desktop generative UI section for the one-shot 17 to 18 migration) stores metadata only in
  `pages` and `page_versions`. Each version's static shell file is written once
  to `<hostStorageRoot>/host/pages/<botId>/<pageId>/v<N>.html` and never
  mutated. Transcripts project `kind: 'page'` items keyed `g<pageId>` (`p` is
  taken by `PromptItem`), ordered alongside widgets and reports in
  `src/host/threads/artifacts.ts` and listed in `bot.library`.
- **Static MCP Apps (`2026-01-26`) shell and bridge.** `buildPageShellHtml`
  writes a single self-contained `.html` file styled from `nsh.json` semantic
  tokens (no color literals): `<base href="about:blank">` followed by the exact
  CSP `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; connect-src 'none'`,
  a fixed top banner showing title, version, and the localized unverified
  notice, the model HTML embedded as JSON with `<`, `>`, `&`, U+2028, and U+2029
  escaped as `\uXXXX`, a `<iframe sandbox="allow-scripts">` populated via
  `srcdoc` with a leading script that deletes `RTCPeerConnection` and its
  prefixed variants, and a minimal MCP Apps host answering `ui/initialize`
  (`protocolVersion: "2026-01-26"`, empty `hostCapabilities`, `hostContext` with
  `platform: "desktop"`, `theme`, `locale`, `displayMode: "inline"`), accepting
  `ui/notifications/initialized` and `ui/notifications/size-changed`, rejecting
  other requests with JSON-RPC `-32601`, accepting messages only from
  `event.source === frame.contentWindow`, and replying with target `"*"`.
  Bridge version 31 adds `shell.openPage` and `shell.savePage` (taking
  `PageRef = { botId, pageId, version? }`) backed by shell-only `bot.pageFile`
  (`{ path, name }`); `shell.openPage` opens the file in the default browser via
  `open_path` and `shell.savePage` copies it through a native `.html` save
  dialog while `shell.saveFile` remains CSV-only.

## Hosted mailbox hold (#410)

`ByokCloudOptions` and `CloudRootStores` require `MailboxWake`. Held
`GET /byok/events` requests have one mode: subscribe through the tenant-bound
mailbox facade before the first read, scan durable rows, and wait for a hint or
the port's fallback interval before reading again. Every live empty response
follows a final read and replay-floor check. Reading is not acknowledgement;
the incoming cursor remains the only acknowledgement and a lost cursor fails
closed with 409. Abort stops further reads and every exit closes the subscription.
`longPollIntervalMs` and `DEFAULT_LONG_POLL_INTERVAL_MS` are removed.

Wake signals contain no delivery authority. Duplicate hints coalesce, lost
hints delay delivery by at most the configured fallback interval (5 seconds by
default), and a hint between an empty read and the wait is retained. The facade
signals only after committed append or a cancellation result containing a
mailbox message. Handlers retain no cross-request subscription state.

Memory and reference-server memory/SQLite compositions use an in-process wake.
Postgres Hosts use one too. Migration 0024's pending-outbox insert trigger
emits a hint at commit for append, cancellation and dead-letter replay, but the
SDK ships no listener for it, so a write from another process reaches a hold
within the fallback interval. Workers Hosts compose one in-process wake per
invocation and choose their fallback latency because Hyperdrive does not carry
LISTEN/NOTIFY. The client and frozen
wire contracts do not change.

### Client intermediate retention (#399)

`DaemonConfig.storage` owns optional budget, scratchRoot, skillPackDataDirs and retention cadence/limits/expiring TTLs. Defaults: 15-minute sweeps, 5-minute pressure sweeps, 256 deletions, 10-second soft pass limit, runtime/old skill revisions 24 hours, daemon/home temps one hour, reader runs seven days, Agent result records seven days and 256 per home, confirmed journal receipts, session ledgers and terminal evidence 30 days, Pi BYOK session files 31 days. Every class declares a bound or an exemption (docs/host-local-storage-layout.md#retention-bounds). Agent result records are still swept under storage pressure. Home temps cannot be configured below one hour; confirmed journal TTL must exceed the seven-day mailbox redelivery window; the Pi session TTL must be at least the session-ledger TTL plus one day. Input preparation retains its own absolute artifact/record horizons and pins; only its timer moves to the unified sweeper. Current skill revisions are resolved from installer lock.json under a shared publication gate. One usage measurement visits at most 65,536 entries across the store, scratch, skill, Agent-home and Pi sessionDir roots in that order. Past that bound it stops: each class whose root it did not finish reports `truncated: true` with lower-bound `bytes`/`entries`, and a class whose roots it never reached is also `measured: false`. Pressure is computed from the lower-bound used bytes and the complete free-space reading; truncation alone neither latches emergency nor fails startup, and an error-free truncated measurement can clear an emergency latch. Real I/O, root identity, journal usage and free-space errors still fail closed.

Reader-run retention reads the complete session reference authority under the idle-home lease using the original pass inspection and soft-time budget. Only after a complete read does its 250 ms deletion window begin; deletion also consumes the remaining pass budget. An incomplete reference scan protects all reader runs in that home, without caching a partial map across passes. A slow home may therefore hold its maintenance lease for the remaining pass soft budget, delaying writer admission; a soft limit does not interrupt an outstanding filesystem call. Progress requires the full scan and some deletion work to fit in that budget.

Startup fully enumerates the owned `exec-sdk` namespace before publishing capabilities. This safety enumeration is outside the maintenance inspection quota and soft wall-clock limit; its I/O cost grows with execution directories retained during the runtime TTL window. Actual SDK tree reclamation remains bounded and an incomplete cleanup still refuses startup. Normally released history alone does not exhaust startup enumeration. Periodic and pressure sweeps retain their existing quotas.

Standalone adapter Hosts must pass `scratch: await createExecutionScratch({ root })` to operation.start and Pi launch resolution. They must await release after child disposal. Scratch roots must be short, absolute, private, canonical and exclusive. On Unix, the root must belong to the current process user before any permission change. Unix socket validation reserves 16 bytes for the runtime socket name and one terminating NUL. The root limit is 61 UTF-8 bytes on macOS and 65 on Linux.

Each configured filesystem path is folded into its on-disk spelling once, at the boundary that owns it, and every consumer uses the folded value (#1030). `DeviceStore.resolveDir` folds `storeDir` for the daemon and every CLI, so the control socket or pipe name, the control token, the Agent-home owner identity, helper `BYOK_STORE_DIR` and every retention root derive from one spelling. The daemon config resolution folds `piByokLauncher.sessionDir` for both the Pi launcher and retention, and storage config resolution folds an explicit `storage.scratchRoot` and each `storage.skillPackDataDirs` entry. Folding resolves Windows name aliases: 8.3 short names and letter case, and letter case on a case-insensitive macOS volume. On Windows any existing component that lstat reports as a link (a symbolic link, or a junction to a drive-letter path) fails with `configured_path_untrusted_link`, reason `windows_link` (#1759). On POSIX it follows a symbolic link only when the link is owned by root or the process user, and the directory holding it is owned by root or the process user and is not writable by group or others unless it has the sticky bit; any other link fails with `configured_path_untrusted_link`. The same rule folds `agentHome.hostStorageRoot` and the local-state relocation roots on every platform. Volume mount points (junctions to `\??\Volume{GUID}\`), subst drives and mapped network drives look like plain directories or roots to lstat, so construction resolves them once to their final drive-letter or UNC path. A mount point to a volume that has no drive letter is expected to have no such final path, so its lookup error fails construction (not yet verified on a Windows host). Known limit: the walk lstats only the configured spelling, so a subst or mapped drive whose backing path contains a link is resolved through that link instead of refused. Only the user who defined the drive mapping, in their own logon session, can create such a spelling. A missing tail keeps its spelling, and any other lookup error fails construction. Store-mutex, path-mutation-gate, Agent-home root and relocation identities stay physical: they use the real path. Retention mutates under a root only when the root's real path equals its spelling; otherwise the sweep fails closed with `retention_root_identity_invalid`.

Without `storage.scratchRoot`, derive the default from the canonical store identity (#493). Resolve the deepest existing ancestor of `storeDir` to its real path, then append any missing path components. If `<canonicalStoreDir>/tmp` exceeds the platform limit, use `/private/tmp/byok-scratch-<hash>` on macOS or `/tmp/byok-scratch-<hash>` on Linux. The hash is the first 16 lowercase hexadecimal characters of SHA-256 over the UTF-8 canonical store path. All aliases of that store select the same fixed root. Otherwise, keep the lexical `<storeDir>/tmp` of the folded store and validate it. If that alias exceeds the limit, construction fails. Windows keeps the lexical path without a Unix socket limit.

An explicit `storage.scratchRoot` must pass validation; an excessive length fails construction. A failed root never triggers a substitute. External roots persist their store ownership. A standalone root is exclusive to its process and must be provisioned fresh on process restart. No silent runtime or root fallback is provided.

Legacy shared-temp prefixes are an operator-invoked migration: doctor inventories exact production names, and only `doctor --fix --yes` with a stopped daemon deletes matching, same-uid real directories. SDK startup never scans shared OS temp. Remove this one-shot scanner in the next minor release. See `docs/migrations/client-retention-399.md` for removed APIs and Host migration.


### Product native asset deployment

`copySdkNativeAssets` is a build-time API. For Windows x64 it copies the pinned
and integrity-verified official Koffi addon; it never downloads in a runtime.
`sdkDistributionManifest` describes Pi pin, reserved helper kinds and native target
files. `reservedHelperKinds` is exactly the set that
`runSdkReservedHelperCommand` accepts. A product passes an absolute `nativeAssetRoot` to SDK-created adapters via
`DaemonConfig`, or to each custom adapter constructor. The daemon's Windows
credential store uses the same `DaemonConfig` value. `readDeviceEnrollmentStatus`,
`readDeviceEnrollmentIdentity` and `createStoredDeviceProofSigner` run without a
daemon, so they take it as an option. An explicit root is scoped
to that adapter's owned process trees and that credential read, and fails closed on missing or modified
bytes without searching installed dependencies. Omission keeps installed behavior.
For Darwin the copier delegates to the existing memory-helper release copier.
For Windows x64 it also copies the Windows memory helper and its manifest into
`agent-memory-fs/`, listed in `sdkNativeAssetTargets['win32-x64'].agentMemoryHelper`
with the policy `product-resigning-allowed`; the Koffi `files` keep
`unmodified-official-addon`. `agentMemoryHelperAssetRoot` remains the separate
memory-helper authority; on Windows x64 the returned `agent-memory-fs`
subdirectory is a valid value for it. Native target metadata is not platform qualification;
Windows SEA qualification requires the actual Windows CI process-ownership fixture.

#### Single-file packaging (#1104)

`sdkDistributionManifest` also gives `nodeEngine` (the client `engines.node`), a
role for every published bin (`bins`: `cli`, `reserved-helper`, `pi-host`, or
`provider-launcher` for the keys custody launcher), the three single-file formats
(`formats`: ESM, CommonJS, SEA) and their shared asset layout. A new bin without a
role fails CI. `@byok-sdk/client/packaging` is the build-time helper:
`byokSdkPackaging` (an esbuild plugin with no esbuild dependency) sets each
format's module `require` or `import.meta.url` and fails the build on any empty
`import.meta` except the reviewed third-party `sdkBundleImportMetaExemptions`.
In a CommonJS or SEA bundle, unpdf's exemption means PDF reads lose its standard
font and CMap defaults. `copySdkPackagingAssets` writes the Pi runtime and native
assets of one target. `bundledSdkHelperHost()` is the running bundle's or SEA's
`sdkHelperHost`. The packaging consistency CI lane runs a complete embedded Host
in each format on macOS, Linux and Windows. A Host that does not use these is
unchanged.

### Embedded Agent-home projection completion waiting

`ByokServer.awaitAgentHomeProjection(deviceId, agentRef, requestId, { signal })`
returns the same durable readback as `readAgentHomeProjection`, once its status
is `applied`, `idempotent`, `stale`, or `conflict`. Unknown requests return
`undefined`; enqueue must precede waiting. It never treats enqueue as completion
and does not poll. The waiter subscribes before its initial read and reads again
on exact tenant/device/AgentRef/request completion hints, closing the
read-to-wait race. Concurrent waiters are independent.

The cloud completion observer runs only after the durable receipt is recorded,
including exact replay. Authentication, capability admission, exact receipt
matching, and first-terminal-wins rules remain authoritative. Observer exceptions
cannot change the recorded result or HTTP response. Hints carry no additional
permission and are never substituted for durable readback.

Abort rejects with the signal reason and removes the subscription, including
while a store read is in flight. Server close rejects pending and future waits,
removes subscriptions, and drains already-started reads before closing storage.
The caller chooses an offline deadline with its AbortSignal. There is no default
timeout or timer. Notification scope is the same embedded ByokServer instance:
a completion (or exact replay) must reach that instance to wake a pending wait.
Writes by another process to a shared store do not provide distributed wakeups.
Already-completed durable records remain readable immediately after restart.


## Tool authorization: `auto` and `all` (#1061)

The local Host chooses one of exactly two tool-authorization modes per task
through one policy document, `DaemonConfig.toolAuthorization`:

```ts
interface ToolAuthorizationPolicy {
  default: 'auto' | 'all';
  byRuntime?: Record<string, 'auto' | 'all'>;
  onAsk?: 'prompt' | 'refuse';
  rules?: { alwaysAsk?: ToolRule[]; allowWithoutAsking?: ToolRule[] };
}
```

`default` applies to every runtime without a `byRuntime` entry; `byRuntime`
overrides the mode for one runtime id. `rules` applies to every runtime. A
config file and an embedded Host supply the same object, and daemon
construction parses it through the same admission boundary before deriving the
internal per-offer resolver (`byRuntime[runtimeId] ?? default` with the same
rules). That resolver is not part of the public config surface. A `byRuntime`
key that names no runtime of the daemon, or `auto` for a runtime without
`toolAuthorizationAuto`, raises `DaemonConfigInvalidError` at construction.
The mode is one daemon-level contract shared by every runtime; adapters do not
carry a permission policy of their own, and the remote offer never selects it.
An invalid policy — including the removed `{ mode }` spelling, a bare mode
string, a function, legacy wording such as `full access` or `inherit`, or a
rule that fails admission — raises `DaemonConfigInvalidError`
at construction (`code: 'daemon_config_invalid'`; the issue path is
`toolAuthorization`), and `checkDaemonConfig` reports the same issue. No
offer ever sees an invalid policy, so there is no per-offer resolution
failure. Without a policy every task runs in `all`. Rule IDs and diagnostic
details stay in that local error. Rules never enter the server protocol,
native settings or model prompt. A running task and its native subagents keep
their snapshot; each new offer, including resume, resolves the current policy
again. The Pi ordinary launch digest contract (`byok.pi.rpc-launch` v13) carries
the loopback gate address without embedding rules: rules live in the daemon
reached through the existing gate.

- `all`: no tool is blocked. The daemon classifies each `tool_use` the runtime
  reports and emits a local `tool-reminder` `DaemonEvent` for a high-risk call.
  Always Ask adds reminders, Allow without Asking suppresses them, and the
  sensitive-path floor cannot be suppressed by Allow. No reminder blocks a call.
  This works for every runtime because it reads the normalized event stream.
- `auto`: the runtime keeps its full Local Agent capability (files, shell,
  local environment, private resources, continuous tasks). Before each native
  tool call executes, the adapter asks the daemon gate. Ordinary calls run
  without asking. Rules can upgrade an ordinary call or allow an otherwise
  high-risk call. With `onAsk: 'refuse'`, a call that still requires approval
  returns `tool_authorization_denied` and emits the regular decision audit. The
  same refusal answers a Host MCP rule that asks and
  `Daemon.requestToolAuthorization` for that task, so the disposition creates
  zero approval waits. The default `onAsk: 'prompt'`
  requests user authorization through the
  task's single approval path (`task.await_approval`, answered by the wire
  `task.approve`/`task.reject` or the in-process `Daemon.approve`/`reject`), and
  the call runs only after approval. Only the Host approves such a call: the
  pending approval has kind `tool-authorization` (`approvals.list` returns
  `kind`), and the control socket's `approvals.resolve` (`byok-agent approve`)
  can reject it but an approve fails with the control error code
  `approval_requires_host` (`APPROVAL_REQUIRES_HOST`) and leaves it pending,
  unless the Host sets `DaemonConfig.localToolApproval: 'allow'`.
  `task-terminal` approvals stay resolvable over the control socket.
  Rejection, the approval timeout, a lost gate
  or a malformed exchange deny the call with
  `tool_authorization_denied` or `tool_authorization_unavailable` as the tool's
  error result; the turn continues.

`auto` requires the adapter capability `toolAuthorizationAuto`. A runtime or
lane without it is declined before claim with `tool_authorization_unsupported`;
it never runs ungated, and no third mode exists. Current coverage:

| Runtime | `auto` | How |
| --- | --- | --- |
| Pi, ordinary RPC lane | Supported | Digest-bound loopback gate in `byok.pi.rpc-launch` v13; a Pi `tool_call` hook registered after every other extension judges the final input; every native pi-subagents child loads the same gate as a required child extension; pi-subagents refuses external-cli, external-job and machine runners while it is present |
| Pi, prepared lane | Supported | Digest-bound loopback gate in `byok.pi.prepared-launch` v8; the same Pi `tool_call` hook asks before every counted tool call. The session has no native tools and no subagents |
| Pi, durable lane | Supported | Digest-bound loopback gate in `byok.pi.durable-launch` v6, shared by every worker of the execution; the harness `beforeTool` hook asks after the parent recorded the tool intent and before the tool runs. A pending approval is an in-flight tool, so a worker crash while it waits ends the execution without replay. No subagents |
| Claude | Supported | SDK `PreToolUse` callback hook registered at `initialize`; the prompt is sent only after the CLI confirms `hooks_applied`. It covers native tools, MCP tools and native subagents and is not skipped by bypass mode, allow rules or `disableAllHooks` (qualified with Claude 2.1.312 against a loopback provider) |
| Codex | Declined before claim | App-server approvals fire only for sandbox escalations, not before every call |
| Grok | Declined before claim | Only client-hosted terminal commands pass through the SDK; Grok's own file tools do not |
| dsh | Declined before claim | No pre-execution hook; the native bridge has no approval channel, so dsh refuses every approval request and returns it to the model as a tool error |
| agy | Declined before claim | No pre-execution hook; a permission request covers only files outside the workspace |

An embedded Host can use `DaemonConfig.resolveOfferOptions` to supply MCP
rules, resource folders and extra registry toolsets (`toolsets`) for a task.
The resolver receives the task and Agent identities. Extra toolsets join the
task's MCP projection under the same checks as the offer's own selection,
which is still recorded as it came.

Classification is one function (`classifyToolCall`) used by both modes. The
precedence is **Always Ask > sensitive-path floor > Allow without Asking >
built-in classifier**. There is no deny rule. A floor still permits approval of
this one call; it prevents an automatic allow rule from bypassing approval.
Always Ask and Allow each match any rule in their list; fields within a rule
must all match. A rule has a unique nonblank `id`, optional display-only
`description`, and a nonempty `match` with these optional selectors:

- `toolName`: exact, case-sensitive native tool name (Pi `bash`, Claude `Bash`).
- `commandGlob`: whole command/cmd text (string arrays are joined with spaces).
  An allow can match only a single simple command: any `;`, `&`, `|`, `<`, `>`,
  newline, carriage return, backtick, `$(` or `${` disqualifies every allow
  rule for that call, including tool-name-only rules. Ask rules still match.
- `pathGlob`: lexically resolved path; ask matches any extracted path, while
  allow requires every extracted path, including batch changes/move targets,
  to match the same rule. An ask also matches each path's real path through
  its nearest existing parent (darwin `/tmp` under a `/private/tmp/**` rule,
  a workspace symlink into a protected directory), so it can only add asks;
  an allow stays lexical. It does not inspect arbitrary argument fields. In
  `auto` paths use the hook's call cwd; `all` has no per-call cwd in its event
  and resolves relative paths against the task workspace.
- `mcpServer`, `mcpTool`: trusted MCP identity from the admitted task tool
  observation, or the normalized event in `all`. Claude shares one runtime
  `mcp_status` lookup between its pre-execution gate and event reporting,
  matching the task's configured command/args and rejecting ambiguous names.
  The gate resolves every server the SDK wrote, the SDK helpers included, by
  that same command/args match, so a Host MCP rule applies to helpers by
  identity and does not deny them for missing identity; helper events still
  carry no `mcp`.
  The gate asks for that lookup only when the policy has an MCP selector.
  Identity lookup consumes the same authorization deadline as approval wait.
  In `auto`, an MCP call without trusted identity is denied when the policy
  includes MCP selectors. Names are not split on `__`; unobserved personal
  MCP tools cannot match these selectors by inference. A custom adapter that
  owns runtime MCP discovery supplies that trusted resolver as the second
  `ToolAuthorizationGate.authorize` argument; wrappers must forward it.

The four glob selectors use the SDK's bounded-state, one-pass matcher, with
identical Node and Bun semantics. Only literals, `*`, `**` and `?` are supported;
`{`, `[` and extglobs (`@(`, `!(`, `+(`, `*(`, `?(`) are rejected, as are patterns
with more than 16 `*` characters. `commandGlob`, `mcpServer` and `mcpTool` stars
match any characters, including `/`; path `*` stays within one segment and
`**` crosses separators, including dot-prefixed segments. `?` matches one
Unicode code point (never a separator for paths). Path separators remain
literal; `**` does not make a neighboring separator optional. Path matching
folds case on darwin/win32 and normalizes Windows separators. Relative
`pathGlob` patterns, and patterns containing `.` or `..` segments, `//` or a
trailing separator, are rejected at admission because a resolved target can
never match them; rejecting them keeps an Always Ask rule from silently
failing open. Commands above 64 KiB UTF-8
cannot match any allow rule; a command selector in an ask rule conservatively
matches them when its other selectors match. Missing required facts do not
match. There is no regex matcher, natural-language reviewer, model call or
added dependency. Description is never executable policy. Command matching
does not resolve Git remote configuration: a literal `origin` is not a repository identity.
Repository-scoped semantic permissions and shell isolation are outside this
contract. Rule validation rejects unknown fields, invalid types, duplicate IDs,
empty selectors, NUL and oversized values rather than discarding them. Both
public `classifyToolCall` and `createAutoToolAuthorizationGate` parse rules
through the same copying/freezing admission boundary; an empty selector set
can never act as a wildcard. A gate keeps its validated snapshot.

Classified gate verdicts and local `tool-authorization` decision events carry
`authorization: { source: 'rule' | 'built-in' | 'floor', ruleIds: string[] }`;
`tool-reminder` carries the same metadata. A denial that happens before
classification (missing or timed-out trusted MCP identity, or a gate
exception) still emits a local `tool-authorization` decision event with the
built-in authorization and empty reasons, so the audit trail is complete. IDs identify winning rules, not
the rules overridden by a higher priority. Local daemon records retain this
metadata without raw command/input/description content. Allowed calls retain
the built-in codes they override as `suppressedReasons`; local decision events
and daemon decision/reminder records preserve those codes. An `all` call whose
high-risk reminder was suppressed emits a local allow audit event, without a
reminder or approval. Observer failures do
not change authorization. Approval still uses the existing single task path
and approvalId; one approval does not create a remembered rule.

The built-in classifier marks a call high-risk when:

- its command text (`command`/`cmd`) matches privilege escalation (`sudo`,
  `doas`, `su`), recursive deletion (`rm -r…`, `find … -delete`, `shred`),
  system modification (`mkfs`, `diskutil`, `fdisk`, `parted`, `dd of=`,
  `shutdown`, `reboot`, `halt`, `launchctl`, `systemctl`, `crontab`),
  destructive or outward git (`push`, `reset --hard`, `clean -f`, `branch -D`,
  `filter-branch`, `filter-repo`), publish/deploy (`npm|pnpm|yarn|bun|cargo|gem|poetry
  publish`, `twine upload`, `gh release create|pr merge|repo delete`,
  `docker push`, `kubectl apply|delete`, `terraform apply|destroy`), a piped
  remote script (`curl|wget … | sh`), permission broadening (`chmod -R`,
  `chmod 777`, `chown -R`), or names a sensitive home path;
- a file tool's path resolves into a sensitive home path (`.ssh`, `.aws`,
  `.gnupg`, `.kube`, `.docker/config.json`, `.config/gh`, `.netrc`,
  `.git-credentials`, `.npmrc`, shell startup files, `Library/Keychains`,
  `Library/LaunchAgents`, `.config/autostart`), read or write;
- a mutating file tool (`write`, `edit`, `multiedit`, `notebookedit`,
  `apply_patch`, `write_file`, `patch`, `search_replace`, `edit_file`) targets a
  path outside the task workspace granted by the daemon.

The built-in fallback treats everything else, including ordinary shell commands,
reads anywhere, writes in the workspace, web, MCP and subagent calls, as normal;
a matching Always Ask rule can still require authorization. The
classifier is lexical: paths resolve against the call's cwd with `~` expanded
and protected-path comparison folds case on darwin/win32. The floor compares
the normalized home and `realpath(home)`, normalizes darwin's
`/System/Volumes/Data` alias, and resolves each declared target through its
nearest existing parent, including symlinks. A failed/uncertain home, protected
root or target resolution disables automatic allow rules; built-in handling
remains. Unknown indirect command forms (scripts, `eval`,
encoded payloads, aliases) are not recognized. It is a tool gate, not an execution sandbox: an allowed shell command can
still reach any file, network or local resource the OS user can.

- **Per-offer write/shell disable for coordinator (`main`) Turns.** The daemon
  reads `coordinator: true` on an ordinary writer offer. For a `'tools-off'`
  adapter (Claude Code, ordinary Pi, Codex), it disables native file-write and
  shell tools and puts selected MCP servers behind a read-only `McpLoopbackGateway`.
  `agy` declares `'prompt-only'` (`#2874`). The daemon declines before claim
  with non-retryable `coordinator_unsupported` when the selected adapter omits
  `coordinator` (ADR-057 D2, ADR-064 D6).
- **Resource folders and runtime-native sandboxes (ADR-057 D2).** Bot resource
  folders are supplied per reader offer via `DaemonOfferOptions.resourceFolders`
  (up to 32 entries of `{ path, access: 'read' | 'write' }` with absolute paths
  outside the Agent home) on adapters declaring
  `RuntimeAdapterDescriptor.readerResourceFolders: true` (Claude Code via
  `--add-dir`, Codex via `workspace-write` writable roots and
  `additionalDirectories`, ordinary Pi via its internal reader home guard, and
  agy using the first writable Git worktree as primary `cwd` with no
  `--add-dir`; non-Git folders decline before claim on agy with
  `unsupported_input` / `resource_folder_requires_git_on_agy`, and non-reader,
  prepared or non-supporting adapters decline before claim with
  `unsupported_input`). Read-only entries use the source directory. When a writable resource folder
  is a Git repository, each thread operates in a detached Git worktree inside its run
  directory at `<runDir>/.byok-resource-worktrees/<sha256(source)>` (reclaimed
  under the idle home lease after unpinning via
  `reclaimReleasedReaderWorktrees`). The daemon grants write access to the run
  directory and `'write'` entries. Pi's internal reader guard receives both
  access modes. Native workspace configuration receives only writable roots.
- **Internal-only Pi guards.** `packages/client` retains two internal,
  non-public file guards for Pi: (1) the ADR-050 dreaming `memory` lane guard
  confining dreaming to `MEMORY.md` and `notes/`, and (2) the Pi `memory-reader`
  home guard keeping the Agent home read-only while permitting writes in the
  thread run directory and writable Bot resource folders when Pi lacks a native OS
  sandbox.

## Daemon configuration contract (#1094)

The [device setup guide](device-setup.md#configuration) owns configuration
validation, effective-value readback, field tiers and operator workflows.
`DaemonConfig` remains the field authority; its generated JSON schema and
upgrade manifest track the public contract. A CLI config file and an embedded
Host supply the same static `toolAuthorization` policy and the same
bundled-runtime isolation options; `createDaemonWithAdapters` configures
injected adapters directly. Host-only options (`hostReservedToolsets`,
`readerToolsetDefaults`, `resolveOfferOptions`, `resolveMcpConnection`) are accepted
only in embedded Hosts and refused in CLI config files: `readerToolsetDefaults`
attaches only to ordinary `memory-reader` offers. `resolveOfferOptions`
receives `taskId` and `agentRef` and can return per-offer MCP tool rules
(ADR-065 D4a–D4b) and per-offer `toolsets` (at most 64). Default concurrency
limits are `DEFAULT_MAX_CONCURRENT_TASKS = 16` (`DEVICE_CONCURRENCY = 16`) per
daemon and `DEFAULT_MAX_CONCURRENT_READER_ATTEMPTS_PER_AGENT_HOME = 8` per Agent
home (matching `BOT_THREAD_CONCURRENCY = 8`; ADR-057 D3). An embedded Host pins
live reader run directories against retention cleanup via
`Daemon.pinReaderSessions(agentRef, sessionRefs)` (ADR-057 D4) and can request
live task tool approval through
`Daemon.requestToolAuthorization(taskId, summary, signal)` (ADR-058 D1).

### Recommended host layout

`resolveHostLayout({ productId, productName, platform?, homeDir?, env? })`
from `@byok-sdk/client/host-layout` returns the recommended local directories of a Host product. It is pure (no
file is read or created), so an installer can call it for any of `darwin`,
`linux` and `win32`. It is the only definition of these paths:
`DeviceStore.resolveDir`, `byok-agent service install` and
`DaemonEffectiveConfig.directories` use the same functions.

| Directory | Owner | darwin | linux | win32 |
| --- | --- | --- | --- | --- |
| `storeDir` (`DaemonConfig.storeDir`; unset means this path) | SDK | `~/.byok/<productId>` | `~/.byok/<productId>` | `%USERPROFILE%\.byok\<productId>` |
| `hostStorageRoot` (`agentHome.hostStorageRoot`) | Host | `~/Library/Application Support/<productName>` | `$XDG_DATA_HOME/<productId>` (default `~/.local/share/<productId>`) | `%LOCALAPPDATA%\<productName>` (default `~\AppData\Local\<productName>`) |
| `agentHomes` = `<hostStorageRoot>/agents` | SDK | | | |
| `logDir` = `<storeDir>/service-logs` | SDK (daemon log, service manager redirect) | | | |

The Host keeps its config file and its own state outside `storeDir`. The
store stays short on purpose: an application-data path is often too long for
runtime Unix sockets under `<storeDir>/tmp`. The result reports where execution
scratch goes with that store (`scratchRoot.source` `store` or `short-root`)
and its socket-path byte budget, by the same rule the daemon applies (#493),
on the lexical path; `config check` reports the value a daemon resolves.
`productId` and `productName` must each be one portable path segment and
`homeDir` must be absolute for the platform; otherwise the helper throws
`HostLayoutInputError` (`code: 'host_layout_input_invalid'`, `field`).
Existing stores are not moved. `DeviceStore.defaultDir` is removed; a Host
that called it uses `resolveHostLayout(...).storeDir`.

### Runtime version policy

`DaemonConfig.runtimes.<id>.versionPolicy` (pi/claude/codex/grok/dsh/agy/opencode/cursor;
adapters also take it as a constructor option) is a complete `RuntimeVersionPolicy` object:
a valid semver `minimumVersion` and an optional Host-only `block` list of `exact`
or component-boundary `prefix` specs ([ADR-060](adr/ADR-0060-runtime-minimum-versions.md)).
It **replaces** the adapter's descriptor default and any constructor option
wholesale through `resolveRuntimeVersionPolicy`; fields are never merged.
`block` is Host-only: a descriptor default carrying a non-empty `block` is
rejected with `invalid_version_policy` (`block_requires_host`), as
are an empty spec, a prefix that does not end in `.`, a duplicate spec, an
invalid or missing `minimumVersion`, or removed legacy keys (`qualifiedVersion`,
`unqualified`, `allow`, `warn`). `config check` reports the issue;
adapter construction fails rather than silently dropping the policy.
`DaemonEffectiveConfig.runtimes[].versionPolicy` reports the effective policy
only — the installed version and verdict belong to `status`/`doctor`, because
`config check` starts no runtime. An unknown field is an error, in
`config check` and at construction alike. The
generated field table and error catalog are in
[device setup](device-setup.md#configuration).

Versions below `minimumVersion` are refused as `version_unsupported`; versions
at or above `minimumVersion` are admitted without a warning unless matched by
Host `block`.
