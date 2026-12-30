# Host browser and desktop toolsets

A Bot in the desktop app operates a browser with [agent-browser](https://github.com/vercel-labs/agent-browser) (driving Chrome for Testing) and the desktop with [Cua Driver](https://github.com/trycua/cua) (`cua-driver mcp`, MIT core only) on worker-thread (`homeAccess: 'memory-reader'`) Turns across Claude Code, Codex, agy and Pi. Both backends are exposed as Host-reserved MCP toolsets behind an isolated `byok-effects-runner` process and governed by Host-owned per-tool permissions, per-Bot site/app grants and live approval prompts. [ADR-058](adr/ADR-0058-external-effect-tools.md) D1, D3, D4, D6

## Architecture and task-scoped authentication

The desktop Host registers two Host-reserved stdio MCP servers (`BROWSER_TOOLSET_ID = 'byok-desktop-browser'` and `DESKTOP_TOOLSET_ID = 'byok-desktop-computer'`) in `DaemonConfig.hostReservedToolsets` and lists both in `DaemonConfig.readerToolsetDefaults` (`examples/desktop-bot-app/src/host/effects/mcp-endpoint.ts`). The names are the Host's own, never a vendor's: a user who configured `cua-driver` or `agent-browser` for their own codex, Claude Code or agy keeps it, and the task server never shares its name (#3134). Owner per-tool decisions are keyed `<server>/<tool>` under these names in `host/permissions.json` (`schemaVersion: 3`).

- Ordinary `memory-reader` worker offers attach `readerToolsetDefaults` locally on the daemon without placing them on wire `requiredToolsets`. Coordinator (`main`) writer offers do not receive them.
- Each reserved entry launches the Host executable's controlled MCP proxy subcommand (`byok-effects-runner mcp <browser|desktop> <serverUrl>`) with `taskContext: true`.
- On every tool call, the proxy exchanges its task context file for a fresh `byok-task-assertion-v1` assertion (`EFFECTS_TOOLSET_AUDIENCE = 'byok-desktop-effects'`) and calls the loopback Host route (`EFFECTS_BROWSER_ROUTE` or `EFFECTS_DESKTOP_ROUTE`).
- The Host authenticates every call through `App.verifyTaskAssertion` with `readerDefaultToolset: true` (requiring a durable `homeAccess: 'memory-reader'` offer and refusing writer offers with `toolset_not_offered`), resolves the calling Bot from the verified `agentRef`, and forwards the call to the isolated runner process.

## Controlled tool surface and untrusted output

The contract (`examples/desktop-bot-app/src/effects/protocol.ts`) is the single source of truth driving the proxy's `tools/list`, the daemon's `HostMcpToolRule` list, the runner's backend `tools/list` check and argument allowlisting:

- **Browser (`BROWSER_TOOL_SPECS`, `agent-browser`):** exposes bounded navigation, snapshot, interaction, tab-list, URL and screenshot tools (`agent_browser_open`, `agent_browser_snapshot`, `agent_browser_click`, `agent_browser_fill`, `agent_browser_press`, `agent_browser_select`, `agent_browser_scroll`, `agent_browser_back`, `agent_browser_screenshot`, `agent_browser_get_url`, `agent_browser_tab_list`). `agent_browser_close` stays runner-internal (`BROWSER_INTERNAL_TOOLS`) and `agent_browser_eval` is excluded. Every model-visible schema sets `additionalProperties: false`, and `FORBIDDEN_BROWSER_ARG_KEYS` rejects any caller attempt to supply `session`, `namespace`, `profile`, `config`, `executablePath`, `userDataDir`, `cdp`, `autoConnect`, `path` or related isolation-bypass fields.
- **Desktop (`DESKTOP_TOOL_SPECS`, `cua-driver mcp`):** exposes bounded inspection and UI interaction tools (`list_apps`, `list_windows`, `get_window_state`, interaction/click/type/hotkey/set_value/scroll/invoke_menu and `kill_app`). AGPL `parse_visual_regions` (`cua-perception`), Cua's own `browser_*` tools, clipboard tools, opaque script/batch runners and driver configuration tools are excluded, and `FORBIDDEN_DESKTOP_ARG_KEYS` rejects `session`, `screenshot_out_file`, `debug_image_out`, `prompt`, `additional_arguments`, `urls`, `locked_input` and related arguments.
- **Data marking and bounds:** external page and window text returned to a Turn is capped at `OBSERVATION_MAX_BYTES` (16 KiB UTF-8) and prepended with `UNTRUSTED_NOTICE` marking it as untrusted external data rather than owner instructions.

## Per-tool permissions, grants and live approvals

Permissions are split cleanly between the daemon's `McpLoopbackGateway` and the Host's effects runner (`examples/desktop-bot-app/src/effects/runner/permissions.ts`):

1. **Gateway denials (`effectsMcpToolRules`):** `McpLoopbackGateway` enforces user `deny` overrides before dispatch and rejects undeclared tools on controlled `readerToolsetDefaults` servers fail-closed. Explicit `allow` non-`high-risk` calls pass directly to the controlled server so the runner can evaluate target-level grants without double prompting.
2. **Per-Bot first-use grants (`<hostStorageRoot>/host/effects.json`, `schemaVersion: 2`):**
   - **Browser:** the first access to a canonical `http://` or `https://` origin (`canonicalOrigin`, rejecting credentials and non-web schemes) requests owner approval (`formatSiteGrantSummary`); once approved, the origin is persisted for that Bot and routine subsequent calls on that origin proceed without re-prompting.
   - **Desktop:** the first interaction with an application (`canonicalAppKey`) requests owner approval (`formatAppGrantSummary`), explicitly stating that the Bot `"will act as you in <app>"`; once approved, the app grant is persisted for that Bot.
   - Settings files with a missing or non-`2` `schemaVersion` or legacy `agentDesktop` keys fail closed (`EffectsSettingsDamagedError`).
3. **High-risk actions always ask:** `kill_app`, destructive/committing hotkeys (`isHighRiskDesktopHotkey`), and element labels, selectors or menu paths matching irreversible categories (`detectIrreversibleAction`: payment, submit, publish, delete/quit) always prompt regardless of existing site or app grants.
4. **Single approval surface:** runner authorization prompts bridge to `Daemon.requestToolAuthorization(taskId, summary, signal)`, surfacing as a live `tool_approval` (`needs_you`) prompt in the initiating thread. Approval executes the call; denial or abort returns `tool_authorization_denied` or `aborted` without invoking the backend.

## Isolated runner sessions and preview screenshots

The Host spawns each backend inside a separate `byok-effects-runner` role process (`EFFECTS_RUNNER_COMMAND`) in its own POSIX process group (or Windows kill-on-close Job Object) with a filtered environment and no secrets:

- On session open, the runner starts the configured native backend executable and verifies `tools/list` against `BROWSER_REQUIRED_BACKEND_TOOLS` or `DESKTOP_REQUIRED_BACKEND_TOOLS`; a missing tool refuses the session (`tools_mismatch`).
- Each Bot has at most one browser session, serialized per Bot while allowing browser work across different Bots to run concurrently within `deviceConcurrency`. The Host has one global desktop session (`DESKTOP_SESSION = 'byok-effects'`), serialized across all Bots.
- Sessions close automatically after `SESSION_IDLE_MS` (10 minutes) of idle time, when closed from Preview, when the Bot is deleted, or when the Host exits. The runner explicitly invokes `agent_browser_close` before the Host terminates the process group so detached browser daemons and Chrome do not outlive the session.
- **Canonical PNG previews:** the model never receives raw screenshots. Inside the runner process, captured images are decoded, scaled to at most `SHOT_MAX_WIDTH` × `SHOT_MAX_HEIGHT` (`1280×800`), and re-encoded as 8-bit RGBA PNGs of at most `SHOT_MAX_BYTES` (`2 MiB`) with no ancillary chunks (SVG and malformed images are dropped). The app renders only these canonical PNGs in Preview (`EffectShot`). If storing the preview image fails, the tool call still succeeds with `previewUnavailable: true` and no `shotId`.

## Browser profiles

Each Bot has its own browser profile directory at `<hostStorageRoot>/host/effects/browser/bot-<botId>/profile` (with backend state/cwd at `<hostStorageRoot>/host/effects/browser/bot-<botId>/run`), and its `agent-browser` session and namespace are `b` followed by the first 16 hex digits of `sha256(botId)`. The session and namespace are hashed so the daemon socket path `<socket dir>/namespaces/<namespace>/run/<session>.sock` stays within the POSIX 104-byte `sun_path` limit regardless of `botId` length; on POSIX, the socket dir and browser `TMPDIR` use a short private directory `/tmp/byok-<uid>-<8 hex>/<session>` (mode `0700`, owned by the user, never a symlink, verified by both Host and runner; on Windows, `<stateDir>/rt`).

- A profile starts blank: it imports no cookies from the user's Chrome, does not auto-connect to the user's browser and holds no saved logins.
- Cookies accumulated by a Bot's own browsing stay in that Bot's profile; deleting the Bot deletes its profile.
- Threads of the same Bot share its browser profile and serialized browser session.
- There is no isolation on the desktop: desktop actions run in the user's own session, and desktop prompts state `"will act as you in <app>"`.

## Install and register the tools

The app does not bundle `agent-browser`, Chrome for Testing or Cua Driver (`cua-driver`). Install them and register their native executables in `Settings › External operations`:

- `agent-browser` and the Chrome for Testing binary it drives, for browser tools.
- `cua-driver`, for desktop tools.

Register native binaries rather than shell launchers. On Windows, register the full path to the native `.exe` (such as `C:\path\to\agent-browser.exe` or `C:\path\to\cua-driver.exe`); npm `.cmd` shims require a shell and the runner starts executables with `shell: false`. [Windows probe](researches/2026-11-30-agent-browser-desktop-mcp.md#p4--windows-native-executables-and-npm-shims)

On macOS, desktop control requires Accessibility and Screen Recording permissions. In a terminal launch chain, macOS attributes both to the launching terminal app, so grant them to the app macOS identifies as responsible. [macOS permissions probe](researches/2026-11-30-agent-browser-desktop-mcp.md#p3--macos-tcc-attribution-from-a-terminal)

## Settings › MCP refuses unmanaged external-effect servers

`Settings › MCP` manages user MCP connectors and refuses `agent-browser`, `cua-driver`, legacy `agent-desktop`, and the Host's own effects proxies run outside the Host (`examples/desktop-bot-app/src/host/settings/mcp-identify.ts`). Before saving a toolset or starting the Host from a registry file, the desktop Host starts each new or changed stdio server once with `shell: false` and a minimal environment, sends MCP `initialize` (protocol `2025-06-18`), and reads `serverInfo.name`. Any server reporting `agent-browser`, `agent-desktop`, `cua-driver`, `byok-desktop-browser` or `byok-desktop-computer` (`EXTERNAL_EFFECT_SERVER_NAMES`) fails closed with `mcp_toolset_external_effect_server` and directs the user to `Settings › External operations`.

| Server | `serverInfo.name` | Source |
| --- | --- | --- |
| agent-browser | `agent-browser` | [`cli/src/mcp.rs` at v0.45.0](https://github.com/vercel-labs/agent-browser/blob/v0.45.0/cli/src/mcp.rs) |
| agent-desktop (legacy) | `agent-desktop` | [`src/mcp/mod.rs` at v1.4.0](https://github.com/vercel-labs/agent-desktop/blob/v1.4.0/src/mcp/mod.rs) |
| Cua Driver | `cua-driver` | [`initialize_result()` in `cua-driver-core/src/protocol.rs` at `cua-driver-rs-v0.73.0`](https://github.com/trycua/cua/blob/cua-driver-rs-v0.73.0/libs/cua-driver/rust/crates/cua-driver-core/src/protocol.rs) |
| Host effects proxy | `byok-desktop-browser` / `byok-desktop-computer` | `runEffectsMcpProxy` in `examples/desktop-bot-app/src/effects/runner/mcp-proxy.ts` |

- The probe identifies the server rather than testing its health: a server that fails to start, exits or does not answer within `IDENTIFY_TIMEOUT_MS` (10 seconds) is not identified and is checked again on the next save, reload or Host start.
- At Host start, an external-effect server found in a hand-edited registry file prevents startup with the refusal error and file path until removed.
- The check catches accidental misconfiguration, not a wrapper deliberately spoofing `serverInfo.name`.

## Licenses

The packaged app's release license gate admits only listed permissive licenses, so an AGPL or GPL-family package fails the package build across main, renderer, Host bundles, copied Host resources and NSH Rust crates. External backend binaries are not bundled; their licenses are:

| Tool | License | Source |
| --- | --- | --- |
| agent-browser | Apache-2.0 | [`LICENSE` at v0.45.0](https://github.com/vercel-labs/agent-browser/blob/v0.45.0/LICENSE) |
| Cua Driver (core) | MIT | [`LICENSE.md`](https://github.com/trycua/cua/blob/cua-driver-rs-v0.73.0/LICENSE.md) and `license` in [`libs/cua-driver/rust/Cargo.toml`](https://github.com/trycua/cua/blob/cua-driver-rs-v0.73.0/libs/cua-driver/rust/Cargo.toml) at `cua-driver-rs-v0.73.0` |

Cua's optional `cua-perception` extension is not MIT — it is installed separately and includes an AGPL-3.0-only OmniParser model. The app never bundles, invokes or depends on `cua-perception`, and `DESKTOP_TOOL_SPECS` explicitly excludes `parse_visual_regions`. [Cua licensing](https://github.com/trycua/cua/blob/cua-driver-rs-v0.73.0/README.md#licensing) · [Perception notices](https://github.com/trycua/cua/blob/cua-driver-rs-v0.73.0/libs/cua-driver/docs/perception-third-party-notices.md)

## Research probes

The empirical probes in the [research report](researches/2026-11-30-agent-browser-desktop-mcp.md) established the `agent-browser` session/namespace override behavior, detached browser daemon lifetime, Windows `.cmd` shim failure and macOS terminal TCC attribution that motivate the `byok-effects-runner` isolation boundary.
