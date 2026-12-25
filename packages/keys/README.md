# @byok-sdk/keys

Pi launcher configuration is explicit, from the published 0.5.0 onward.
Set `pi_model` on `ProviderRegistry.configure` for profiles used by Pi:

```ts
const pi_model = {
  contextWindow: 1_000_000,
  maxTokens: 131_072,
  reasoning: true,
  thinkingLevel: 'low',
  thinkingLevelMap: {
    off: null, minimal: null, low: 'low', medium: null,
    high: 'high', xhigh: null, max: 'max',
  },
  compat: {
    supportsStore: false, supportsDeveloperRole: false,
    supportsReasoningEffort: true, supportsUsageInStreaming: true,
    maxTokensField: 'max_tokens', thinkingFormat: 'zai', zaiToolStream: true,
  },
} satisfies PiModelConfig;
```

These illustrate declared GLM-5.3-Flash/Pi model settings, not Host input budgets
or automatic defaults. Import `PiModelConfig` from this package. The bounded
`PiModelConfigSchema` rejects unknown fields, incomplete level maps and
unsupported selected levels; it accepts no identity, URL, header or secret.
Use the exact provider's authoritative configuration. Missing `pi_model`
permits direct provider transports but rejects Pi admission and launch.
Configuration changes alter the profile hash and registry revision, fencing
stale tasks before credential access. The launcher projects the selected
thinking level through its own argv, not delegated overrides.

An `openai_compatible` profile can set `api` to `'openai-completions'` or
`'openai-responses'`. When `api` is absent, Pi uses `'openai-completions'`.
The projection writes `api` on the Pi provider. It never infers `api` from
the base URL or the model name. An `anthropic` profile always projects
`'anthropic-messages'` and must not set `api`.

`thinkingLevelMap` is optional. A declared map must map all seven levels.
Without a map, Pi applies its own handling of each level, as it does for a
pi-ai catalog model that has no map. For a reasoning model, Pi then offers
`off` through `high`. The schema refuses `xhigh` and `max`, because Pi offers
them only when a map names them.

### `pi_model` from the pinned pi-ai catalog

`piModelConfigFromPinnedCatalog({ provider, api, model, thinkingLevel })`, from
`@byok-sdk/keys/pi-catalog`, returns the `pi_model` for one entry of the pi-ai catalog that
`@byok-sdk/client` pins. `PI_MODEL_CATALOG_PI_AI_VERSION` names that pi-ai
version. The table is a checked-in generated file. When the client pin of
pi-ai changes, run `bun scripts/keys/generate-pi-model-catalog.ts`; a client
test fails until the file matches the pinned pi-ai. This package does not read pi-ai at
run time.

```ts
import { piModelConfigFromPinnedCatalog } from '@byok-sdk/keys/pi-catalog';

const result = piModelConfigFromPinnedCatalog({
  provider: 'zai', api: 'openai-completions', model: 'glm-5.3', thinkingLevel: 'high',
});
if (result.ok) {
  // result.config is a PiModelConfig. result.input lists 'text' and 'image';
  // declare 'image-input' in the profile capabilities when it has 'image'.
}
```

The result is one of these:

- `{ ok: true, config, input }`: the entry, expressed exactly.
- `{ ok: false, reason: 'unrepresentable', fields }`: `PiModelConfig` cannot
  express the entry. `fields` lists each blocking field path.
- `{ ok: false, reason: 'thinking_level_unsupported', supported }`: the entry
  does not support the requested level.
- `{ ok: false, reason: 'not_in_catalog' }`: no such entry. The table has the
  vendors in `MODEL_PROVIDER_VENDORS` and the apis in `PI_MODEL_APIS` only.

The mapping from a pi-ai catalog entry to `pi_model`:

- `contextWindow`, `maxTokens`, `reasoning` and `inputLimits` are copied.
- `thinkingLevelMap` is copied when the entry has one. It must then declare
  all seven levels. Pi reads an absent level differently from `null` and from
  the level name, so the mapping does not fill one in. An entry with a partial
  map is refused with `thinkingLevelMap.<level>` for each missing level. An
  entry with no map gives a `pi_model` with no map, for example MiniMax M2.7
  and Z.AI GLM-4.7.
- `api` is copied for `'openai-responses'`. It is omitted for
  `'openai-completions'`, the default, and for `'anthropic-messages'`, which
  the `anthropic` adapter decides. An entry whose `api` is not the vendor's
  adapter is refused with `api`.
- `compat` keys are copied only when they are in `PI_COMPAT_KEYS_BY_API[api]`.
  Other keys are refused as `compat.<key>`.
- `id`, `name`, `provider`, `baseUrl` and `type` come from the profile, and
  `cost` is not projected. They never cause a refusal.
- Any other field, for example `headers` or `promptCache`, is refused by name.
  A field that a later pi-ai adds is refused until this package carries it.

`PI_COMPAT_KEYS_BY_API` has these keys. Pi receives each one verbatim.

| Pi api | Compat keys |
| --- | --- |
| `openai-completions` | `supportsStore`, `supportsDeveloperRole`, `supportsReasoningEffort`, `supportsUsageInStreaming`, `maxTokensField`, `thinkingFormat`, `zaiToolStream`, `supportsLongCacheRetention`, `supportsStrictMode`, `requiresReasoningContentOnAssistantMessages`, `sendSessionAffinityHeaders` |
| `openai-responses` | `supportsDeveloperRole`, `supportsLongCacheRetention`, `supportsStrictMode` |
| `anthropic-messages` | `supportsLongCacheRetention`, `forceAdaptiveThinking`, `sendSessionAffinityHeaders`, `allowEmptySignature` |

An `anthropic` profile also accepts the `openai-completions` keys, as it did
before. Pi's Anthropic compat schema does not read them.

`PI_THINKING_LEVELS` is generated from the same pinned pi-ai
(`MODEL_THINKING_LEVELS`). The `@byok-sdk/client` Pi hosts import that pi-ai
list directly. Call `assertPiLaunchArgs(profile)` on a parsed profile before
you save it: it throws when the Pi rpc host would refuse the `--provider`,
`--model` or `--thinking` value that the launcher appends. The launcher makes
the same check before admission and before spawn.

The prepared runtime entry compiles `'openai-completions'` only. It refuses a
profile that declares `'openai-responses'`, `providerId` or `inputLimits`. It also refuses
`compat.supportsLongCacheRetention`, `compat.supportsStrictMode`,
`compat.requiresReasoningContentOnAssistantMessages` and
`compat.sendSessionAffinityHeaders`, because the frozen prepared wire does not
carry them. A profile without `thinkingLevelMap` passes: the prepared wire may
leave the map out.

### Recover provider credentials from an offline store

Each provider store owns a stable `credentialNamespaceId`. Pass the base
`SecretStore` to `ProviderRegistry` and the Pi launcher. They apply the store's namespace. For direct credential tools,
open `base.scope(profileStore.credentialNamespaceId)` and use
`modelProviderSecretName(profileRef)` within it. Custom profile stores must
persist a unique `ps_` identifier with 32 lowercase hexadecimal digits when
created and keep it across opens. The envelope backend does not guarantee
concurrent write safety across stores.

`inspectProviderProfileStore(path)` checks a private copy under `os.tmpdir()`
with the store's SQLite open rules. All writes during the check target that copy.
The original store and nearby files, including SQLite sidecars, are only read.

If `inspectProviderProfileStore(path)` reports `new-path-repair` with
`PROVIDER_STORE_SCHEMA_STALE`, preserve the database, create a new store on
another path and re-enter the provider keys. Older shared-scope databases lack
a namespace. Report cleanup as incomplete and leave shared entries in place.
Before upgrading, a user can remove a credential in the old version's settings
if they can verify its ownership and that it is no longer in use.

For a store with a recognized namespace, obtain user approval, stop all writers
and launchers for that store identity, and close its DB. Copies retain the same
identity and credentials, so clean up only after every copy of that identity is
retired. Provision a fresh DB to run a second, independent store.

```ts
import { removeRetiredProviderCredentials } from '@byok-sdk/keys';

await removeRetiredProviderCredentials(retiredPath, originalBaseSecretStore);
```

Use the original OS user, backend, service prefix, account scope and Keychain
settings when constructing `originalBaseSecretStore`. The helper validates an
offline copy before calling the backend. It uses the DB's namespace and removes
only names evidenced by profile and pending custody rows. Any `-wal`, `-shm` or
`-journal` causes `PROVIDER_STORE_UNAVAILABLE`. After a crash, retain the DB
and sidecars together, recover an independent backup with the old build, close
it and retry with that copy. Unknown layouts or invalid identity rows return
`PROVIDER_STORE_SCHEMA_STALE`. A backend failure can leave cleanup partial.
Report it, retain the DB and retry with the same backend once the problem is
resolved. Already absent entries are safe to retry.

`listProviderProfileSecretNames(path)` returns sorted, unique names from the
same offline check for diagnostics. An empty list means the DB contains no
candidate names. Report cleanup as incomplete when the original backend cannot
be verified or orphaned entries may remain. For manual cleanup of a retired
namespace, inspect entries under the exact `<base>.scope.<retired-id>.` prefix,
including the final dot. Verify the account and Keychain in Keychain Access on
macOS or the user name in Credential Manager on Windows. On Linux, inspect a
Secret Service inventory using exact `service` and `account` attributes and
avoid exposing values. Delete only entries whose ownership and retirement are
confirmed.

### Your own OpenAI-compatible gateway

A gateway that you run yourself, for example magpie, is an external
authority. It translates the protocol for the upstream service. The SDK
projects only the profile's `base_url` and `pi_model`. It does not rewrite
requests for a gateway or infer settings from the gateway's model list.

This profile reaches OpenCode Go through a local gateway:

```ts
await registry.configure({
  profile_ref: 'gateway-opencode-go',
  provider_kind: 'custom',
  adapter: 'openai_compatible',
  auth_mode: 'bearer',
  base_url: 'http://127.0.0.1:3425/v1',
  model: 'opencode-go/deepseek-v4.1-flash',
  display_name: 'OpenCode Go via local gateway',
  capabilities: [],
  pi_model: {
    api: 'openai-completions',
    providerId: 'opencode-go',
    contextWindow: 1_000_000,
    maxTokens: 384_000,
    reasoning: true,
    thinkingLevel: 'high',
    thinkingLevelMap: {
      off: null, minimal: null, low: 'low', medium: null,
      high: 'high', xhigh: null, max: 'max',
    },
    compat: { sendSessionAffinityHeaders: true },
  },
}, gatewayKey);
```

- `pi_model.providerId: 'opencode-go'` explicitly selects Pi's OpenCode Go
  reasoning replay and session-header behavior. It requires
  `api: 'openai-completions'`. Models not served by OpenCode Go must not set
  it, including other models on the same gateway. Without it the Pi provider
  id remains `byok-sdk-<profile_ref>`; no name, URL or provider kind infers it.
- `model` is the gateway's model id.
- Take `contextWindow`, `maxTokens`, `reasoning` and `thinkingLevelMap` from
  the gateway's own model list for that id.
- `gatewayKey` is the gateway's key, not an OpenCode credential. Read it from
  the gateway's local configuration and hand it to `configure`, which writes
  it to the OS credential store. Use `auth_mode: 'bearer'`: the `pi-prepared`
  and `pi-durable` entries refuse a keyless profile, see
  [Pi provider launcher](#pi-provider-launcher).
- An `http` `base_url` is accepted only for a loopback host.

`compat.sendSessionAffinityHeaders` makes Pi send its session id in the
`session_id`, `x-client-request-id` and `x-session-affinity` headers. The
declared OpenCode Go identity also sends `x-opencode-session`; the gateway
must preserve a stable OpenCode session for requests from one Pi session.
The prepared runtime entry refuses both the provider id and this compat key,
so this profile does not run on `pi-prepared`. The recorded run used `pi-rpc`.

Pi 1.6.0 uses the declared `opencode-go` identity to replay a streamed
`reasoning` value as `reasoning_content`, including on an assistant message
that carries a tool call. A gateway that already returns `reasoning_content`
keeps that field. The declared identity also makes Pi send
`x-opencode-session` directly to the gateway. The SDK does not translate either
payload. At `thinkingLevel: 'high'` the model may answer a simple turn without
thinking. The recorded replay run used `'max'`.

One run through magpie is recorded in
[OpenCode Go via a local gateway](../../docs/researches/2026-11-09-opencode-go-via-gateway.md).

The SQLite profile schema changes in this candidate. Existing stores are
rejected and preserved: explicitly provision a separate current-schema store
after reviewing the old configuration. Do not delete an old store or infer its
missing model settings. Opening a store never converts it.

Key-based BYOK: a validated provider profile, credential-backed auth headers, and
direct transports to OpenAI-compatible and Anthropic providers.

Choose `provider_kind: 'opencode-go'` explicitly for OpenCode Go. Key checks
send a fresh `x-opencode-session` per check; the endpoint URL does not select
this behavior. The added kind widens the SQLite `provider_kind` CHECK set.
An older store is refused with `PROVIDER_STORE_SCHEMA_STALE` and remains unchanged.
For Pi execution also declare `pi_model.api: 'openai-completions'` and
`pi_model.providerId: 'opencode-go'` explicitly; the provider kind does not infer
Pi's identity. See the [0.42.0 Host upgrade checklist](../../docs/releases/host-upgrade-0.42.0.md#opencode-go-key-checks-and-profile-stores)
and [offline preparation evidence](../../docs/researches/2026-11-10-opencode-go-key-check-preparation.md).

Status: **P5 + Pi provider launcher done** — the pure-function layer (K0), the `SecretStore` layer
backed by the macOS Keychain and the Windows Credential Manager (K1), and the
configure/resolve registry with pluggable profile persistence (K2) have all
landed. K3 settled the settings-page question, recorded under
[Not in this package](#not-in-this-package). Provider secrets stay in the OS credential store.

## Security boundary

`@byok-sdk/keys` is a separate package with a separate security model from
`@byok-sdk/client` / `@byok-sdk/server` / `@byok-sdk/protocol`. Those three dispatch tasks to
agent runtimes the user already authenticated, and their credential-isolation
rule (`packages/client/src/types.ts:120-124`, audited in
`docs/security-review-m5-pilot-entry.md`) promises the dispatch path never
touches credentials. This package's job *is* to hold a provider API key, so it
lives on the other side of that line: `client`, `server`, and `protocol` must not
depend on `keys`.

Three consequences hold today and are the package's standing constraints:

1. `client`, `server`, and `protocol` must not gain a dependency on `keys`.
2. `@byok-sdk/keys` is outside the scope of the M5 credential-isolation claim.
   Installing it is opting into a package that holds a provider API key, and
   that choice is yours, not something the dispatch SDK does on your behalf.
3. The optional `byok-pi-provider-launcher`, or a host launcher built on
   `runPiProviderLauncher`, is the only supported composition
   with agent dispatch. It receives non-secret provider/model ids and paths,
   opens the already-provisioned profile database read-only, reads the OS
   credential only when the selected profile requires one — under the store's
   configuration lock, only for the exact profile it projected, and never while
   a credential change is pending — writes a private
   process-scoped Pi projection, reconstructs the Pi child environment from a
   closed platform/proxy baseline, and inherits stdio. It hands the exact key
   to the rpc host and the durable worker over a private IPC channel, which
   the child closes before it builds any tool; Pi then holds the key only in
   memory, so no tool shell and no process environment of those children
   contains it. Only the prepared host, which runs no native tool, receives
   the key in its environment. It opens no listener and never returns the key
   to the daemon.
4. `@byok-sdk/keys` may depend on protocol-free `@byok-sdk/core` for
   `TruthStore`; it must not depend on `protocol`, `client`, `server`, `cloud`,
   or `cloud-dataplane`, and none of those packages may depend on `keys`.

The full declaration of the boundary between the two security models is
[`docs/security.md`](../../docs/security.md), section *Key management
(`@byok-sdk/keys`) is a separate package with a separate security model*.

## Key custody

A provider key comes only from the user of the device, through
`ProviderRegistry.configure` or `replaceSecret`. The SDK has no path by which a
Host sends one.

- `ProviderRegistry.replaceSecret(profileRef, secret)` changes only the
  credential; profile revision and hash — and every exact binding a Host
  holds — stay the same.
- **Custody** (`custody.ts`): every credential writer and reader holds the
  profile store's configuration lock (cross-process for SQLite: an EXCLUSIVE
  lock on the `<db>.config-lock` sibling, released by the OS if the process
  dies). Writers record a secret-free pending marker before the OS write and
  clear it in the same SQLite transaction that commits the profile. Readers —
  the registry client and the launcher — refuse while a marker exists, so "old profile + new key" is never readable.
  A marker left by a crash is never resolved by guessing; only a change that
  supplies a new key (or a delete) clears it.

## Model route

`@byok-sdk/keys/model-route` holds the headless logic of a Pi model route page:
vendor, model, thinking level and key. It loads in a browser. The host renders
the page; the functions give it everything else.

```ts
import {
  applyModelRouteChange, createModelRouteDraft, modelRouteContext,
  modelRouteSubmission, modelRouteView,
} from '@byok-sdk/keys/model-route';

const context = modelRouteContext({ stored, policy }); // stored: the device's public profile state
let draft = createModelRouteDraft(context);
draft = applyModelRouteChange(draft, { field: 'provider_kind', value: 'zai' }, context);
draft = applyModelRouteChange(draft, { field: 'model', value: 'glm-4.7' }, context);
const view = modelRouteView(draft, context); // fields: visible, required, value, choices, error
const submission = modelRouteSubmission(draft, context);
if (submission.ok) {
  // On the device: parse submission.profile with ModelProviderProfileSchema
  // (adding enabled and the timestamps), then pass a `replace` key to
  // ProviderRegistry.configure.
}
```

- The model view lists pinned catalog entries as `representable` (input, reasoning,
  thinking levels) or `unrepresentable` (blocking paths). Model ids are the default labels.
- Choosing a vendor fills its adapter, auth mode and base URL and resets the
  model. `custom` gets no defaults unless the policy's `custom_defaults` sets
  them.
- Choosing a representable entry sets `model_source: 'catalog'` (or `'host'`
  for a policy override). The thinking level is `off` when that is the
  model's only level (a non-reasoning model, for one). Otherwise it becomes
  `PI_DEFAULT_THINKING_LEVEL`, generated from the pinned pi-coding-agent,
  when the model supports it, and the user picks one when it does not. Any
  other model is
  `manual`: the user supplies `pi_model`, checked by `PiModelConfigSchema`.
- Catalog and policy entries apply only at the vendor's own base URL: the
  pinned Pi fills undeclared `compat` keys from the endpoint URL. There, a
  representable entry equals the pinned pi-ai built-in model's configuration
  field by field. Pi's run-time branches on its own provider id are not part
  of that promise, because catalog-derived providers use `byok-sdk-<profile_ref>`.
  A manually declared `pi_model.providerId: 'opencode-go'` selects Pi's own
  OpenCode Go replay and session-header branches. In pi-ai 1.6.0 Anthropic
  message threads default on for requests to `api.anthropic.com`, including
  projected Anthropic profiles when a session ID is available. The other
  branches that differ by provider ID include the following.
  - openrouter `anthropic/*` `cacheControlFormat`. No representable entry is
    affected.
  - the xai `reasoning.encrypted_content` include. Only grok-4.3 at `off`
    (effort `none`) differs: pinned Pi adds it to a built-in request and byok
    does not. Every other level sends the same request, and grok-4.5 and
    later cannot be set to `off`. AWS Bedrock's grok-4.3 model card says
    `none` turns reasoning off, so no reasoning is replayed; xAI does not
    document a `store: false` replay of a reasoning item without
    `encrypted_content`. Not checked against the xAI API.
  - cerebras body-less overflow detection. Only a 400 with an empty body
    differs. The pinned `openai` 7.59.0 keeps an error body that has no
    `error` key, and the overflow body Cerebras is reported to send
    (`context_length_exceeded`) matches pi-ai's generic overflow patterns
    under any provider id, so both ids compact and retry. No empty-body 400
    overflow has been captured.
  - the Responses tool-call id, only when replaying history from another model
    or provider id (a model change, or a changed `profile_ref`). Then pi-ai
    flattens `callId|itemId` into one call id, on both the call and its output,
    for every provider except `openai`, `openai-codex` and `opencode`. Turns
    with the same model match the built-in openai requests.
  - the error message prefix.
  - openrouter billed cost (`usage.cost.totalFromProvider`), read from the
    response only. byok usage events carry no cost.

  The client's pinned catalog drift test keeps a review list of these
  branches.
- Errors are codes from `MODEL_ROUTE_ERROR_CODES`, one per visible field. A
  change value of the wrong type, as page JSON may carry, gets a code too.
- Policy `models` lists the only model ids a vendor admits, from any source. A
  Host entry is offered only when `PiModelConfigSchema` accepts its config, it
  projects the api it is listed under, and the vendor adapter's profile rules
  (`providerProfileRouteIssues`) accept it; otherwise it is unrepresentable,
  and selecting it falls back to manual. `modelRouteContext` throws on a
  policy that repeats a Host entry or has one whose model id a profile cannot
  hold, or whose `default_thinking_level` its `config` does not support.
- A Host entry's optional `default_thinking_level` is the level a draft takes
  when that entry is selected. It applies after a kept valid level and before
  `off`-only and Pi's default; a stored valid level is never replaced.
- The key is write-only. A view shows `keep`, `none` or `replace`, never the
  key. `providerSecretReusable` keeps a stored key only while `profile_ref`,
  `provider_kind`, `adapter`, `auth_mode` and the normalized `base_url` are
  unchanged; the device rechecks a save with it.
- The device rechecks a save with `modelRouteSubmission` on its own
  `modelRouteContext()`: its stored profile, its policy, the pinned catalog.
  A context sent by the page could claim a stored key or a catalog entry that
  does not exist, so the device never uses one.
- `src/fixtures/model-route/*.json` are vectors (draft and change to new draft,
  view and submission) for a host that reimplements the functions.

## Not in this package

**There is no settings-page HTTP server here, and there will not be one.** The
source this package was ported from ships one — a localhost listener on a random
port, guarded by a token plus `Host`/`Origin`/CSP checks, serving
`/api/model/configure` and `/api/model/test`. It was evaluated for this package
at milestone K3 and deliberately excluded. Three reasons:

- **The host owns its own UI.** A settings page is product surface: its
  branding, its routing, its invoke protocol, and its idea of what "configured"
  should look like to a user. Shipping one from a library means every consumer
  either accepts our product decisions or works around them.
- **This is a library, not a local web server.** A package you `npm install` to
  hold a key should not decide to bind a socket. Anything that listens has a
  lifecycle, a port, and an availability story that belongs to the application,
  not to a dependency of it.
- **A key custodian does not open a listening port.** Every listener is an
  entry point into the process that holds the API key. The narrowest defensible
  posture for a component whose whole job is key custody is to expose no
  network surface at all, so there is nothing to authenticate, rate-limit, or
  CSRF-guard in the first place.

**The alternative: call `ProviderRegistry` directly.** Everything the settings
page did is available as a normal API. A host renders its own page and, in its
own request handler, calls `configure()`, `list()`, `get()`,
`setDefaultModelProvider()`, or `delete()`; to verify a key before committing to
it, resolve a client and call `testConnection()` on it. The registry never
returns the secret — `ProviderStatus` reports `secret_configured: boolean` and
nothing more — so a host can serve that object to its own UI without a
redaction step.

**The page logic: `@byok-sdk/keys/model-route`.** The rules behind a Pi model
route page are pure functions: the vendor and catalog choices, field linkage,
field error codes, the stored-key reuse rule and the submission. The host calls
them in its page or on the device, renders the result and writes its own copy.
The entry listens on nothing and imports no custody module, so the three
reasons above stand, and the host page still underwrites the key. See
[Model route](#model-route).

### What this transfers to you

This exclusion moves a security property, and the move is the point of this
section. In the source, the settings page was part of the same local process
and never sent the API key anywhere; **the package itself underwrote the
guarantee that the key does not leave the machine.**

With the page gone, `@byok-sdk/keys` guarantees only its own half: the key goes
into the OS credential store, it is never written to the profile store, it is
never present in any `ProviderStatus`, and it leaves custody only in the
`authorization` / `x-api-key` header of an explicit client request or toward
the pinned Pi child launched for that exact profile (over private IPC to the
rpc host and the durable worker, in the environment of a prepared host).
**Everything between the user's keystroke and
`configure(configuration, secret)` is now yours.** If your settings page posts
the key to your own backend before handing it to this package, or renders it
back into a response, or logs the request body, the key has left the machine —
and no property of this package prevents that. You are the custodian of that
path now.

## Node version and storage backends

`engines.node` is `>=24.22.3`, aligned with its `@byok-sdk/core` contract
dependency and the workspace release floor.

| Backend | Requirement | Behaviour below it |
| --- | --- | --- |
| `InMemoryProviderProfileStore` | Node 24.22.3+ | — the whole configure/resolve lifecycle works |
| `SqliteProviderProfileStore` | Node 22.5+ (`node:sqlite`) | fails closed with `PROVIDER_STORE_UNAVAILABLE` |
| `byok-pi-provider-launcher` | Node 22.5+ (`node:sqlite`) and macOS/Windows for authenticated profiles | fails closed; `auth_mode: none` does not require a credential backend |

On macOS, an isolated host may select one explicit credential authority with
`MacOsKeychainSecretStore({ keychainPath: '/absolute/path/to/keychain-db' })`
or the launcher's `--macos-keychain-path` flag. The path must be absolute and
single-line. Once selected, availability and every credential operation use
that keychain only; the store never also searches the user default keychain.
The launcher rejects this macOS-only flag on other platforms.

Only on-disk profile persistence needs the newer runtime. `node:sqlite` shipped
in Node 22.5 and spent part of the 22.x line behind `--experimental-sqlite`, so
a version-number comparison would be wrong in both directions; call
`isSqliteAvailable()` to branch, and constructing a `SqliteProviderProfileStore`
without it throws `ByokKeysError` with code `PROVIDER_STORE_UNAVAILABLE` rather
than degrading to a plaintext file.

All profile-store methods are asynchronous. InMemory and SQLite remain
independently selected local authorities; the TruthStore adapter is another
authority selection, not a mirror, migration shim, cache, or dual-write path.
It stores the complete four-ID provider registry as one versioned deterministic
snapshot so delete and the one-enabled invariant share one CAS decision.

Each normalized profile also has an exact credential-free binding. The
registry exposes `profile_revision` (a strictly advancing decimal derived from
`updated_at`) and `profile_hash` (SHA-256 over the normalized runtime-relevant,
non-secret record). `exactProviderProfileBinding()` and
`assertExactProviderProfileBinding()` are the local authority used by Agent
admission. Base URLs and credential bytes never enter the wire binding.

For `byok-profile` launches, the Pi launcher receives the exact ref,
revision/hash, model, and required capabilities. A validation-only invocation
checks the read-only SQLite authority before task claim; the launch invocation
checks the same fields again before reading the OS credential or spawning Pi.

## Pi provider launcher

The bundled `byok-pi-provider-launcher` reads keys from the platform OS store
with the default storage options. A host that stores keys with other options
(for example a macOS `storagePrefix` or `account`) builds its own launcher
executable on the same custody code, and points the client
`piByokLauncher.command` at it:

```ts
import {
  MacOsKeychainSecretStore,
  parsePiProviderLauncherOptions,
  runPiProviderLauncher,
} from '@byok-sdk/keys';

const options = parsePiProviderLauncherOptions(process.argv.slice(2));
process.exitCode = await runPiProviderLauncher(options, {
  createSecretStore: () => new MacOsKeychainSecretStore({
    keychainPath: options.macosKeychainPath,
    servicePrefix: options.secretServicePrefix,
    storagePrefix: 'host-b64-v1:',
  }),
});
```

`runPiProviderLauncher` applies the same checks as the bundled executable:
the exact profile and model, the exact binding, the runtime-entry refusals,
the custody lock, and the pending-change refusal. It calls
`createSecretStore` only for a profile that requires a key, and only under
the configuration lock. It forwards SIGINT and SIGTERM to the Pi child and
resolves with the child's exit code. The launcher adds the namespace read from
`--profile-db` to the base store. The host applies `secretServicePrefix` and
`macosKeychainPath` when its base store uses them. With the bundled launcher,
`--secret-service-prefix` includes any existing native account scope. Custom
accounts or storage markers use a Host-built factory that reconstructs the base
store.

The Pi projection keeps the profile URL convention of the direct clients.
For the `anthropic` adapter, Pi's Anthropic SDK appends `/v1/messages` to the
projected `baseUrl`. The projection therefore removes that suffix from the
keys client endpoint `modelApiUrl(base_url, 'messages')`. A catalog
`base_url` such as `https://api.anthropic.com/v1` projects
`https://api.anthropic.com`. An Anthropic profile whose endpoint does not
end in `/v1/messages` fails Pi admission with `PROVIDER_URL_INVALID`. The
direct `AnthropicMessagesClient` still accepts it.

For `auth_mode: 'none'`, the `pi-rpc` projection sets the fixed, non-secret
`apiKey` `PI_AUTH_NONE_API_KEY` (`byok-sdk-auth-none`). Pi refuses a request
without a key, and documents a dummy key for keyless servers. The endpoint
therefore receives `authorization: Bearer byok-sdk-auth-none`; the launcher
reads no credential. The `pi-prepared` and `pi-durable` entries require a
launcher-delivered key, so a keyless profile fails their admission with
`PROVIDER_PROFILE_INVALID` before a child starts.

## Module inventory

Every module under `src/`, one line of responsibility each. The public surface is
whatever `index.ts` re-exports; nothing here is reachable by deep import.

| Module | Contents |
| --- | --- |
| `index.ts` | The package barrel — the single public entry point, and the only supported import path |
| `errors.ts` | `ByokKeysError` (`code` + message) and `BYOK_KEYS_ERROR_CODES`, the code strings consumers branch on |
| `provider-profile.ts` | zod schema for the model provider profile and its cross-field rules as pure functions; no Node dependency |
| `provider-profile-binding.ts` | Exact credential-free revision/hash binding for a validated profile (`node:crypto`) |
| `model-route.ts` | The `@byok-sdk/keys/model-route` entry: catalog view, draft functions, field error codes and the stored-key reuse rule; browser-safe |
| `pi-runtime-defaults.generated.ts` | `PI_DEFAULT_THINKING_LEVEL`, generated from the pinned pi-coding-agent |
| `headers.ts` | `providerHeaders()` and fail-closed `requiredProviderSecret()` |
| `url.ts` | `normalizeProviderUrl()` with the HTTPS / loopback / private-network guard |
| `http.ts` | Shared transport guards: injectable `fetch`, total request deadline (default `PROVIDER_TIMEOUT_MS`, 15 s), bounded JSON, HTTP error classification |
| `openai-client.ts` | `OpenAiCompatibleChatClient` — chat/completions, injected `fetchImpl`, `requestTimeoutMs` for long non-streaming generations |
| `anthropic-client.ts` | `AnthropicMessagesClient` — Messages API, injected `fetchImpl`, `requestTimeoutMs` for long non-streaming generations |
| `secret-store.ts` | The `SecretStore` contract one credential entry is read and written through, plus the shared value/encoding guards |
| `secret-value.ts` | The secret shape rule both OS backends share and the 2560-byte ceiling, with no Node dependency |
| `secret-name.ts` | Runtime validation of secret entry names and namespaces, including the dot exclusion that stops one scope from spelling out another's storage key |
| `secret-scope.ts` | `SecretScope` and the envelope-scoped store that partitions a credential store by account and workspace |
| `macos-keychain.ts` | `SecretStore` backed by the macOS Keychain via the `security` CLI |
| `windows-credential-manager.ts` | `SecretStore` backed by the Win32 credential API, called in process through koffi (the optional dependency pinned with `@byok-sdk/client`); every native call goes through one FIFO with a 15 s deadline that includes the wait |
| `command-runner.ts` | The `CommandRunner` injection seam the macOS backend is written against, so no unit test touches a real credential store |
| `profile-store.ts` | The `ProviderProfileStore` persistence contract, plus the in-memory implementation |
| `sqlite-profile-store.ts` | `SqliteProviderProfileStore` — on-disk profile persistence on `node:sqlite` |
| `sqlite-support.ts` | Runtime `node:sqlite` capability detection and owner-only database file/directory creation |
| `registry.ts` | `ProviderRegistry` — the configure / replaceSecret / list / resolve / delete lifecycle that binds a profile store to a secret store under the custody lock and hands back a ready client |
| `custody.ts` | Credential-custody contract: configuration lock and pending markers |
| `provider-key-check.ts` | `checkProviderKey` — one bounded live check with a closed-set outcome; a reasoning-only length response gets one 2048-token retry within the same deadline |
| `pi-provider-projection.ts` | Credential-blind Pi `models.json` projection for one validated profile/model |
| `pi-provider-launcher-core.ts` | Closed launcher argv contract, the public `runPiProviderLauncher` entry, the custody snapshot the launcher reads its key through, and auth-mode-aware exact secret resolution |
| `bin/pi-provider-launcher.ts` | No-listener credential-custody executable: `runPiProviderLauncher` with the platform OS store and its default storage options |

Auth modes map to headers as follows, and this mapping is the package's wire
contract:

| `auth_mode` | Headers added on top of `accept` / `content-type` |
| --- | --- |
| `bearer` | `authorization: Bearer <secret>` |
| `x_api_key` | `x-api-key: <secret>`, `anthropic-version: 2023-06-01` |
| `none` | none |

A profile declaring `bearer` or `x_api_key` without a secret fails closed with
`PROVIDER_SECRET_MISSING` instead of sending an unauthenticated request.

## Provenance

Ported symbol by symbol from `aip-main-open@c6a5385`
`apps/local-agent/src/providers.ts`. The AiphaBee narrative and finance domain
symbols listed in `docs/researches/HANDOFF-byok-keys.md` §4.5 deliberately stayed
behind; the clients here take generic `messages` / `max_tokens` / `system`
parameters instead of building domain prompts.

Runtime dependencies and size budgets: [entry dependency contract](../../README.md#entry-dependencies).
