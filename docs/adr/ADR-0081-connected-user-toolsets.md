---
schemaVersion: archcontext.adr/v1
title: Connected user toolsets in the embedded Host
decidedAt: 2026-12-12
appliesTo:
  - capability.sdk.sdk-root
  - component.sdk.client-execution
  - capability.desktop.desktop-bot-app
---

# ADR-0081 Connected user toolsets

The owner approved [#2978](https://github.com/aimpact-inc/byok-sdk/issues/2978) for this round. A user can connect a supported tool in Settings and separately choose which Bots can use it. Signing in never grants a Bot access.

## Choosing a connection

1. Prefer the tool's native login, including device authorization where available. Leave custody with the vendor CLI and read back its status, as in [ADR-0058 D5](./ADR-0058-external-effect-tools.md). A failed login never changes the credential type.
2. For a remote MCP tool that uses OAuth, reuse [ADR-0076](./ADR-0076-remote-mcp-oauth.md). Settings starts interactive authorization. A task can request an existing connection or report that sign-in is needed. It cannot initiate browser login.
3. For a local stdio tool that requires an API key, accept input through the local custody surface and store the key in the OS credential store. Only the approved child receives the required environment variable. A scan never imports a credential. Do not persist keys in toolset definitions, Bot conversations or task data.

4. **A server added by its address, [#3265](https://github.com/aimpact-inc/byok-sdk/issues/3265).** Settings › Custom tools takes only an https address (http only on loopback) and a name, as a custom connector does. The Host asks the server how it signs in: OAuth with dynamic client registration goes through rule 2; a server that refuses without a sign-in it can describe takes a static access token, entered once through the custody surface, stored in the OS credential store under the profile's secret service prefix and sent as `Authorization: Bearer` only by the Host gateway to that origin; a server that answers without sign-in connects as it is. A server that needs a pre-registered OAuth client or speaks only SSE is refused with one line and nothing is stored. The address lives in the same OS store, keyed by the connection ID, because the ID cannot be reversed into it; the registry keeps only the ID. The Linear catalog shortcut is this dialog with its address filled in and keeps its connection ID formula.

A scan result identifies a candidate. The Host checks the selected definition again on connect. Bulk import skips entries that need a decision. Connecting verifies the MCP service and its tools before reporting success. An unavailable credential store or unsupported definition leaves the tool unavailable.

## Registry and execution

**Composition boundary, 2026-12-12 · [ADR-0088](ADR-0088-sdk-capability-extensions.md).** User customization can select a reviewed binding for a Bot. A reusable configuration may describe which connection is needed. It cannot transport a live login, promote that binding into a [reserved product definition](ADR-0065-desktop-bridge-domains-connect-usage-permissions.md) or transfer the previous owner's approvals. A receiving Host resolves the connection locally and checks what the selected runtime supports.

Keep connected servers in the user registry for discovery, reload and explicit selection. Store an opaque connection ID in place of executable or HTTP configuration. The embedded Host binds the ID to its product, toolset, server and reviewed definition. A changed binding gets a new ID. An unknown or revoked binding cannot be used. A downstream Host can supply its own reviewed definitions and implement the same resolver with its own OS custody backend.

The wire still carries logical toolset IDs. Connected entries require a task-scoped loopback gateway so adapters never receive upstream credentials and calls remain subject to tool authorization. Keep them out of prepared tasks until that path can enforce the same invariants. A downstream can select the toolset in an ordinary task on a gateway-capable adapter. (Revision, #3502: search exposure was removed, so its restriction no longer applies.)

Revoking a connection aborts the active binding and stops its upstream work. Removing a tool from a Bot only changes that Bot's selection. Removing a locally stored API key does not revoke the credential at the provider.
