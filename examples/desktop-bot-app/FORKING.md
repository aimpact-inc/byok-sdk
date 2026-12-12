# Forking the desktop Bot app

This app is a template for a SaaS team's own desktop client. It has a native NSH Mixed shell, a supervised Host child, and K8 Bots on the device. This guide covers five things: what to copy, what to rebrand, where your SaaS takes over the roster and history, how to follow SDK upgrades, and how to ship updates. [README.md](README.md) describes the architecture, and #1499 records the design.

## 1. Copy

Copy the whole `examples/desktop-bot-app/` directory into your repository at the SDK release tag you build on. Copy it as one unit: the bridge, the NSH app (`nsh-app/`), the Rust shell (`native/byok-shell/`) and the Host are written against each other, and `BRIDGE_VERSION` must match exactly between the shell and the Host it ships. Keep `scripts/nsh-pin.json`: it pins the NSH CLI every build and test runs through.

Then replace the workspace dependencies:

| In this repository | In your fork |
| --- | --- |
| `@byok-sdk/client`, `@byok-sdk/server`, `@byok-sdk/keys`, `@byok-sdk/bot-collaboration`: `workspace:*` | The npm packages at the version of the tag you copied. The SDK packages are released together under one version, K8 (`@byok-sdk/bot-collaboration`) included, so pin all of them to exactly that version. |

K8 is a dependency, not code you copy: you take its fixes by bumping the version with the rest of the SDK. `@byok-sdk/bot-collaboration` reaches npm with the first release the repository owner publishes after #1845. Until then no version of it exists on npm to pin. The app imports K8 through its entries only:

- `@byok-sdk/bot-collaboration`: `BotCollaboration`, `teamSnapshot` and `TeamModeError`, `createBotPersonaProjection`, `botLedgerOptions`, and the message types.
- `./host-kit`: Host adapter types and `historyRowFromTurn`, `RetentionRefused`.
- `./testing`: tests only. The synthetic `ResultStubAdapter`. Import `InMemoryDeviceCredentialBackend` from `@byok-sdk/client/testing` and inject it as `deviceCredentials` into the daemon. A test using `openLTestHost` must also pass `deviceCredentials: new InMemoryDeviceCredentialBackend()`; that fixture supplies no default.
- `./rules`: the app does not import it.

Import only from these entries: a deep import into the package's files is not part of its contract.

What you do not need: `scripts/ci/*` and `.github/workflows/ci.yml` are this repository's gates. Take the `desktop` job of `ci.yml` as the model for your own pipeline, because the package smoke there is the only check that runs the packaged Host on all three platforms.

## 2. Rebrand

| Where | What | Rule |
| --- | --- | --- |
| `brand.config.ts` `productName` | Window title, OS application name, tray tooltip | Free to change. |
| `brand.config.ts` `productId` | The SDK product id. It names the local stores (`resolveHostLayout`), the OS credential entries and the Linux executable. | The Host and Rust shell both read this value. It may differ from the final segment of the bundle id. Choose it once. A changed id is a new product with empty stores: no migration reads the old ones. |
| `brand.config.ts` `externalOrigins` | The https origins a link may open in the system browser | Everything else stays refused. |
| `brand.config.ts` `releasePageUrl` | The https page where users download a new version by hand: Settings › Updates links it for an update the app cannot install, and the startup screen while the app cannot start | A link only when its origin is in `externalOrigins`. Without one, Settings › Updates says to get the installer where the app came from, and the startup screen shows nothing. |
| `brand.config.ts` `instruction`, `roles` | The base instruction of every Turn, and the "New by role" presets | Free to change. |
| `brand.config.ts` `firstRun` | Which role presets first run seeds: `{ bots: 'first' }` (default), `'all'`, or a list of preset ids in brand order | Every listed id must name a role preset (an unknown id throws at startup). Resume after restart is out of scope: once one Bot is saved, the roster is not empty and first run does not show again; create any remaining presets from "New by role". |
| `brand.config.ts` `models` | Agent picker order and labels, keyed by runtime adapter id. The first composed one is the default execution. It does not decide which runtimes exist: the Host's composed adapters do, and unlisted ones follow under their adapter id. | A Bot stores the catalog id (the adapter id, or `pi:<profile_ref>` for a keys profile), so reordering or relabelling is safe. A label for a runtime the Host did not compose is unused. |
| `nsh-app/brand/ui.ts` `fonts` + `nsh-app/brand/assets/fonts/` | Brand-owned font files (`sans`, `serif: ... \| null`) | Importing a font file registers it before the first frame; unimported files stay out of the bundle. Set `serif: null` and drop serif imports for a sans-only app. Family names stay in `nsh-app/nsh.json` (`theme.cssVars.theme["font-sans"]`, `tailwind.fontFamily.serif`, `ui-hans`, `ui-hant`; the two `ui-*` lists start with the sans family, so change them with `font-sans`). |
| `nsh-app/brand/ui.ts` `mark` + `nsh-app/brand/assets/` | Optional `{ light, dark? }` brand mark drawn with `productName` at the start of the sidebar's top row | Leave `undefined` to keep the default row. Dark appearance uses `dark`, or `light` when `dark` is omitted. |
| `nsh-app/brand/ui.ts` `avatars` + `nsh-app/brand/assets/` | Optional `Readonly<Record<string, ImageAsset>>` Bot avatars keyed by role preset id from `brand.config.ts` | Leave `undefined` to keep initials on every Bot surface. Every key must name a role preset id (an unknown key throws at startup). Bots created from a preset persist `preset` across rename and restart; Bots without one (or without a brand avatar for their preset) fall back to initials. |
| `nsh-app/brand/locales/{en,zh-Hans,zh-Hant}.json` | Brand wording overlay merged over `nsh-app/locales/` at startup | Brand values win. Override `language.name` to rename a locale in the language picker (e.g. `繁體中文（香港）`). Brand-only keys must exist in `en.json` and keep matching interpolation arguments and `.one`/`.other` pairs (`i18n.test.ts` checks them). |
| `nsh-app/assets/brand/app-icon.png` (`nsh-app/nsh.json` `icon`) | The app icon in the Dock, Finder, the Windows taskbar and the Linux launcher | One square 1024 × 1024 px PNG; packaging refuses another size. Replace the file, or point `icon` at your own. |
| `nsh-app/assets/tray/` | Tray icons: `trayTemplate.svg` on macOS (a template image, drawn in the menu bar's text color), `tray.png` elsewhere | Separate from the app icon. Keep the file names, or change the imports in `nsh-app/src/desktop.ts`. |
| `nsh-app/nsh.json` `name`, `id`, `version`, `theme.cssVars`, `tailwind.fontFamily` | The packaged app name, its reverse-DNS id, its version, semantic theme tokens (`primary`, `link`, `progress`, …), and font families (`serif`, `ui-hans`, `ui-hant`) | Set your own `id` before the first release. It is the macOS bundle id and the Windows app id, which installed updates must keep; the updater reads it from this file when it is built and refuses a manifest for another id. Override `link` (gated at 4.5:1 on `background`/`card`/`popover`) and `progress` separately when `primary` is a light accent. |

The UI reads only semantic theme tokens from `theme.cssVars` in `nsh-app/nsh.json`, verified in light and dark by `nsh-app/src/ui/theme.test.tsx`. `nsh-app/DESIGN.md` describes the design.

## 3. Your SaaS as the roster and history authority

K8 runs in `team: 'external'` mode with an external history. In this app, the authority for both is the local Host store (`src/host/store/store.ts`, SQLite under `<hostStorageRoot>/host/`). `src/host/k8/conversation.ts` is the only code that talks to both sides.

The seam is synchronous today. `HostStore` runs on `node:sqlite` `DatabaseSync`, and `Conversation` calls every store method without `await`: `recordInput` and `bindInput`, `recordClear` inside the synchronous `clear()`, `saveBot` with its `admit` check running inside the store transaction, `roster`, `raiseRevision`, `history`, `retainableRoots` and `markRetained`. A Promise-returning replacement would typecheck, and its rejections would go unhandled, which breaks store-first and fail-closed. So a remote authority changes `Conversation` too:

- Every store call is awaited, and `clear()` becomes async, along with `ConversationService.clear` behind `thread.clear`.
- `saveBot`'s `admit` check (K8's `teamSnapshot` and the catalog check) runs on the candidate roster before the authority commits it, because the commit is no longer a local transaction that the check can abort.
- The keyed-command semantics below move into your API: the same action id returns the first result, other arguments conflict.

The invariants `Conversation` relies on:

- **Store first, then K8.** Every user command is written to the authority before K8 sees it, keyed by the UI's action id. A retry with the same id returns the first result, and the same id with other arguments is a conflict (`StoreConflictError`). At the next open, `unboundInputs()` and K8 `inputRoot` finish a send that the authority holds but K8 may not.
- **Roster revision.** `roster()` returns the Bots with a revision that only grows. On K8 `stale_team`, `raiseRevision(above)` moves the authority above K8's revision, and the roster is sent again. A candidate roster passes K8's own snapshot check (`teamSnapshot`) before the authority commits it.
- **History.** `history(botId, turnId)` returns the Bot's ended Turns after its clear epoch, each with the reply the user saw. `recordClear` writes only an epoch marker and deletes nothing.
- **Reply visibility (R1).** `Conversation` hands `recordTurn` a reply only after the Turn's intent concluded `succeeded` with that reply's task id, and after the body read back through `tasks.agentMessage` matches its `contentHash`. See ["Reply visibility"](../../packages/bot-collaboration/README.md#reply-visibility) in K8's README. Your API must not show a reply from any earlier point.
- **Retention.** `retainableRoots()` lists the roots whose Turns all ended in the authority; only those are offered to K8 `retain`, and `markRetained(root)` records it.

When the authority cannot be reached, the command fails and the UI shows the error. Do not keep a local copy as a second authority. K8's README sections "External team authority" and "External history authority" ([`packages/bot-collaboration/README.md`](../../packages/bot-collaboration/README.md)) define the K8 side of this contract.

### Verified finance widgets

Declare each trusted data producer in `extensions/host.ts` through the Host composition option
`snapshotSources`, for example `[{ toolsetId: 'research', server: 'quotes', tool: 'get_history' }]`.
Use a product-reserved toolset with direct exposure. The Host matches the frozen task binding
and the exact server and tool on every render. Only register tools that supply their own data.
A read permission alone does not establish a source. The bundled market-data tools with a
widget projection are already registered. See [ADR-068 D3.3](../../docs/adr/ADR-0068-gen-ui-a2ui.md).

## 4. Following SDK upgrades

Each SDK release has a Host upgrade guide in `docs/releases/host-upgrade-<version>.md`. Upgrade one release at a time and work through its guide as a checklist:

1. Bump every `@byok-sdk/*` dependency to the same exact version, `@byok-sdk/bot-collaboration` included.
2. For each section of the guide, decide whether it touches this app. Sections that always touch it: store compatibility (the Host prechecks `inspectDaemonStores`, `inspectSqliteStore` and `inspectProviderProfileStore` at start and migrates a keys store only on `migration-required`), Pi and packaging (`resolveSdkHosting`, the SEA helper re-entry), runtime environment policy, and anything under "Bot collaboration". Record your decision for each section in your upgrade PR.
3. Re-check reply visibility against K8's README if the guide changes K8 or `tasks.agentMessage`.
4. If you change the bridge, raise `BRIDGE_VERSION` in `src/bridge/protocol.ts`. A shell and a Host of different versions refuse each other on purpose.
5. Run the app's typecheck and tests, then the package smoke on macOS, Windows and Linux before you release.

A refused store, or a device enrollment the embedded server refuses, stops the Host with its reason. The app never repairs a store on its own, so an upgrade that changes a store contract needs its migration step in that release. The window shows the reason and offers diagnostics export, the restore below, and start fresh. Start fresh moves the stores aside, clears the old device enrollment, and restarts as a new device.

## 5. Shipping updates

The template ships the update client (`nsh/updater`, driven by `nsh-app/ext/byok-nsh-adapter/src/updater.rs`, ADR-052 D5) and no update server.

- **Automatic updates, on by default.** Set the feed and key below and your app updates itself (#2929): shortly after start and every 4 hours it checks your feed, then downloads and verifies an update it can install while the app keeps working. The sidebar then shows the new version with one **Restart and update** button; installing always waits for that press (ADR-052 D5). Users can turn this off in Settings › Updates › **Update automatically**, and can still check by hand. An update the app cannot install in place (for example an AppImage) is not downloaded: the notice links `brand.releasePageUrl`.

- **Feed.** Set `BYOK_UPDATE_FEED_URL` and `BYOK_UPDATE_PUBLIC_KEY` (the Ed25519 public key) together when you package (`bun run package`); one without the other fails the build, and without both the build has no updater. The app reads `<feed>/latest.json` and `latest.json.sig` and checks the signature with that key, so sign each `latest.json` with the matching private key, which never ships in the app. Upload the update archives that packaging writes beside the installers to any static HTTPS host, and upload `latest.json` and its signature last, because a client reads them to find the archive.
- **Install.** When an update is ready, the app waits for the user's Restart and update, stops the Host, copies the current stores to `<hostStorageRoot>/host/snapshots/<version>/`, writes a completion marker last (only the latest complete snapshot is kept), and only then installs. If the snapshot fails, nothing installs and the Host starts again on the current version. An install the app cannot do in place links `brand.config.ts` `releasePageUrl` instead.
- **Rollback.** Install the previous version again. When its Host stops on the newer data, the window offers "Restore data of version …" from that version's complete snapshot. The restore stops the Host, moves the current stores aside, copies the snapshot back and restarts. A Host that runs on the current data gets no restore offer. The snapshot is the only rollback; there is no automatic downgrade, and a partial snapshot is never offered.
- **Signing.** `node scripts/nsh.mjs package --sign` reads the environment only: macOS `CSC_NAME` (a Developer ID Application identity) and `BYOK_NOTARY_PROFILE` (a `notarytool` keychain profile); Windows `BYOK_WINDOWS_CERT_SHA1` (a certificate thumbprint in the user store). On macOS, `--sign` signs, notarizes and staples the `.app` before placing it into the `.dmg` and the update `.tar.gz`, then signs, notarizes and staples the `.dmg`, so offline Gatekeeper checks work on the installed app and updates as well as the disk image. Without `--sign`, macOS signs ad hoc and Windows stays unsigned, which is enough for CI but not for users. Packaging checks that `koffi.node` keeps the SDK's pinned SHA-256, because the SDK refuses a modified addon.

## Known limits

- The packaged Host is a Node SEA, so Pi cannot run background subagents or workflows. Such a request fails the Turn with `pi_background_unavailable`, and foreground subagents work (#1499 R2).
- Linux has no login item (`settings.loginItem` reports `supported: false`).
- The roster, history and Host run on the user's device. A remote Host variant is outside this template.
