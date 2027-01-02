# Forking the desktop Bot app

This app is a template for a SaaS team's own desktop client. It has a native NSH Mixed shell, a supervised Host child, and Bots on the device. This guide covers five things: what to copy, what to rebrand, where your SaaS takes over the roster and history, how to follow SDK upgrades, and how to ship updates. [README.md](README.md) describes the architecture, and #1499 records the design.

## 1. Copy

Copy the whole `examples/desktop-bot-app/` directory into your repository at the SDK release tag you build on. Copy it as one unit: the bridge, the NSH app (`nsh-app/`), the Rust shell (`native/byok-shell/`) and the Host are written against each other, and `BRIDGE_VERSION` must match exactly between the shell and the Host it ships. Keep `scripts/nsh-pin.json`: it pins the NSH CLI every build and test runs through.

Then replace the workspace dependencies:

| In this repository | In your fork |
| --- | --- |
| All `@byok-sdk/*` dependencies marked `workspace:*` in [package.json](package.json) | The npm packages at the version of the tag you copied. The SDK packages are released together under one version, `@byok-sdk/bot-collaboration` included, so pin all of them to exactly that version. |

For an **offline full desktop fork** installed from local `.tgz` release tarballs instead of npm:

- Place all published `@byok-sdk/*` tarballs in your local `packages/` directory and pin all of them in both `dependencies`/`devDependencies` and `package.json` `overrides` so transitive `@byok-sdk/*` dependencies stay on the local archives.
- Use `bun install` rather than `npm install` when `overrides` points at local `file:./packages/*.tgz` archives (`npm install` can stall resolving transitive local tarball overrides).
- Ensure `byok-sdk-platform-<version>.tgz` is a **release-complete** tarball containing `dist/native/agent-memory-fs/*` (published npm tarballs and `bun run build:release` include these helpers; a plain monorepo `bun run build && bun pm pack` omits them, which makes `bun run build:host` fail on missing native helper assets).

Upgrade `@byok-sdk/bot-collaboration` with the other SDK packages. The app imports it through two public entries only:

- `@byok-sdk/bot-collaboration`: `Turns`, `Routines`, `Dreaming`, `Views` and `Ear`, which run the Bots over the Host.
- `@byok-sdk/bot-collaboration/rules`: the types of threads, turns, cards and rules, and the pure functions over them.

Import only from these entries: a deep import into the package's files is not part of its contract.

Keep the synthetic runtime (`ResultStubAdapter`), the portable headless routine helper, and recorded market responses in `src/test/` (`src/test/routine-headless.test-support.ts`, `src/test/result-runtime.test-support.ts`, `src/test/mcp-gateway.test-support.ts`, and `src/test/market-data/`). The Notion disconnect tests (`src/host/notion/disconnect.test.ts`) also run locally. Only the SDK checkout runs `scripts/testing/desktop/notion.test.ts`, which exercises the real OAuth client with private fixtures. For a standalone fork, copy the SDK root `tsconfig.json` as `tsconfig.base.json` and `scripts/vitest/tmp-root.mjs` from the matching tag, update `extends` and `globalSetup` to those local paths, and remove `../../scripts/testing/desktop/notion.test.ts` from `tsconfig.json` and `vitest.config.ts`. Keep private SDK paths out of production imports.

`scripts/ci/*` and `.github/workflows/ci.yml` are this repository's gates. Take the `desktop` job of `ci.yml` as the model for your own pipeline, because the package smoke there is the only check that runs the packaged Host on all three platforms.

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
| `nsh-app/brand/ui.ts` `pages` | Optional fork pages `{ id, label, icon, render }`: sidebar rows under All, each opening its page in the centre column under its title ([ADR-0091](../../docs/adr/ADR-0091-fork-pages-and-prepared-conversations.md) D2) | `id` is lowercase letters, digits and `-`, unique; `label` is a key in `nsh-app/brand/locales`. A page reads and changes product data with `callProduct` and gets a message ready for a Bot with `prepareConversation` (`nsh-app/src/store/product.ts`). Leave `undefined` for no pages. |
| `nsh-app/brand/locales/{en,zh-Hans,zh-Hant}.json` | Brand wording overlay merged over `nsh-app/locales/` at startup | Brand values win. Override `language.name` to rename a locale in the language picker (e.g. `繁體中文（香港）`). Brand-only keys must exist in `en.json` and keep matching interpolation arguments and `.one`/`.other` pairs (`i18n.test.ts` checks them). |
| `nsh-app/assets/brand/app-icon.png` (`nsh-app/nsh.json` `icon`) | The app icon in the Dock, Finder, the Windows taskbar and the Linux launcher | One square 1024 × 1024 px PNG; packaging refuses another size. Replace the file, or point `icon` at your own. |
| `nsh-app/assets/tray/` | Tray icons: `trayTemplate.svg` on macOS (a template image, drawn in the menu bar's text color), `tray.png` elsewhere | Separate from the app icon. Keep the file names, or change the imports in `nsh-app/src/desktop.ts`. |
| `nsh-app/nsh.json` `name`, `id`, `version`, `theme.cssVars`, `tailwind.fontFamily` | The packaged app name, its reverse-DNS id, its version, semantic theme tokens (`primary`, `link`, `progress`, …), and font families (`serif`, `ui-hans`, `ui-hant`) | Set your own `id` before the first release. It is the macOS bundle id and the Windows app id, which installed updates must keep; the updater reads it from this file when it is built and refuses a manifest for another id. Override `link` (gated at 4.5:1 on `background`/`card`/`popover`) and `progress` separately when `primary` is a light accent. |

The UI reads only semantic theme tokens from `theme.cssVars` in `nsh-app/nsh.json`, verified in light and dark by `nsh-app/src/ui/theme.test.tsx`. `nsh-app/DESIGN.md` describes the design.

The shared controls and icons come from [NSH Design](https://github.com/aimpact-inc/nsh-design).
Import through `nsh-app/src/ui/index.ts` so all screens use your brand typography and control defaults.
To adopt a new shared release, pin its reviewed revision in `nsh-app/nsh.json`, run `nsh check` and `nsh test`
from `nsh-app/`, and commit the resulting `nsh.lock` with the manifest.

### Product extensions and packaged assets

Use [`extensions/host.ts`](extensions/host.ts) to supply the product's Host roles and composition. A custom `runArgvRole` handles only its own commands, returns an exit code on completion and returns `undefined` for the rest. Built-in commands run first. An unclaimed command exits with status 1. Start the supervised Host with no arguments. Use the `helperHost` executable and optional entry supplied to `createExtensions` for child commands. Choose either this factory or static composition fields. Keep the same role names and argument handling in development and in the Node single executable (SEA).

Because `bun run build:host` bundles `src/host/launch.ts` and `extensions/host.ts` into CommonJS (`dist/host/host.cjs`), do **not** load extension JSON fixtures via `import.meta.url`-relative `readFileSync` paths — they break inside the CJS bundle. Use static JSON imports (`import fixtures from './fixtures.json' with { type: 'json' }`) so esbuild embeds them directly.

Beyond `productToolsets`, `snapshotSources`, and `mcpToolRules`, a desktop fork can supply:

- **Pure-data SDK declarations (`readOperations`, `reportDeclarations`, `confirmableActions`)**: declared on `@byok-sdk/device`'s `HostCompositionExtensions` and validated fail-closed at startup (`validateDesktopHostExtensions` / `validateHostCompositionExtensions`) without carrying accounts, credentials, executors, or approvals.
- **`reportExtensions`**: replace or extend the report block registry, outlet, custom domain `genui` catalogs/adapters (`ReportExtensions.genui`), and Markdown block formatting (`ReportExtensions.renderBlockMarkdown`). Non-finance extensions can target the built-in Host-bound `aimpact-inc/byok/data/v1` `DataTable` catalog without loading optional `fin-ui` assembly modules (`src/host/genui/finance-assembly.ts` / `nsh-app/src/features/conversation/genui/finance-assembly.tsx`). Optional dev-ui cards (`CodeSample`, `MetricCards`, `StructuredDetails`) register the same way via `withDevAssembly` in `extensions/host.ts` and `registerDevUiPlugin()` in `nsh-app/App.tsx`; no built-in tool creates a dev-ui card yet. Drop both calls to omit dev-ui completely. Until dev-ui 0.8.0 is on crates.io, `nsh-app/nsh.json` and `nsh-app/nsh.lock` pin the commit in `src/host/genui/dev-ui.catalog.pin.json`.
- **`confirmableExtensions`**: actions that a Bot can propose and the owner confirms on a card. An extension is `{ extensionId, actions }` (`ConfirmableExtension` in `src/host/bots/contract.ts`). `actions(deps)` gives an `ActionGroup`:
  - `actions`: each one is an `Action` of `@byok-sdk/host/extensions`. Its name is `<extensionId>/<action>`, and its input schema is closed and bounded (`additionalProperties: false`, `maxLength`, `maxItems`). `repeatable` is always `false`: the owner confirms every one, and no rule does it for him.
  - `run` is called at most once for a card. It gives `done` with a receipt, or `not_done` with a reason when nothing happened and nothing can happen later. Look at `call.signal` directly before the step that cannot be taken back. Make every id from `call.id`, never from a random number.
  - `find` is called when nobody knows how `run` ended, for example after a crash. It looks at what `run` left and changes nothing. Without proof it answers `unknown`, because after `not_done` a Bot can propose the action again.
  - `offer(bot)`: what this Bot can propose now, and the values that its drafts can have. An action that needs a login is not in it without one.
  - `face(card, end)`: the title, the target and the fields of the card. Every value of the draft has to stand in it, and no local path. Otherwise the card shows as an unknown action, and the owner cannot confirm it.
  - `guidance`: when a Bot should propose the actions.

  The texts of `not_done` and the receipt reach the owner and the model, so they hold no secret. `createLocalReportSaveExtension` in `src/host/connectors/local-report-save.ts` is a complete example: it saves one version of a report as one file and finds it again by a mark in its last line. An `extensionId` cannot begin with `byok`, `host`, `system`, `watch`, `k8`, `rule`, `bot` or `remote`. The window shows every extension in the same way, so no NSH or Rust code changes. Only the desktop window confirms such a card, never a phone or the Web relay.
- **`productMethods`**: Host methods your `brand/ui.ts` `pages` call through `product.call` ([ADR-0091](../../docs/adr/ADR-0091-fork-pages-and-prepared-conversations.md) D2): `[{ extensionId, methods: { name: { handler(params, context), remote? } } }]`. `extensionId` follows the `confirmableExtensions` rules; method names are `[a-z][A-Za-z0-9]*`. A handler validates its own `params`, answers JSON, keeps credentials in the Host, and gets `context.caller` (`desktop` or `web`), `context.signal` and `context.prepareConversation(input)` (`thread.prepare`: brings the window forward on a Bot's thread with a message in its composer, or sends it with `send: true`). Only methods declared `remote: true` answer the Web relay (for example the product site's "Run on computer"); phones never reach `product.call`.
- **Headless testing (`composeHost`)**: pass `adapters` and `now` directly on `HostCompositionOptions` (plus `effectsToolsFetch: offlineFetch` from `src/host/effects/fake-tools.ts` for offline runs) in standalone fork tests instead of spying on `createRuntimeAdapters` (which throws `TypeError: Cannot redefine property` on native ESM `.tgz` modules). Both `HostStore.open` and the Bots take their time from `now`. Use `createHeadlessClock` and `createRoutineHeadlessHelper` from `src/test/routine-headless.test-support.ts` to drive real `routine.create` / `routine.runNow` / `routine.update` scheduling without fixed sleeps; initialize `createHeadlessClock()` at `initialMs >= Date.now()` so the embedded server wake clock does not auto-fire scheduled wakes prematurely. When driving headless `render_widget(data_table)` against `DesktopResultRuntime`, emit matching `tool_use` / `tool_result` session events so the Host's task observation store records the `snapshotRef`. Changing an extension's `approveTools` list or runtime evidence (`source` / `toolVersion`) rotates `bindingDigest` and marks existing routine grants `stale` until re-approved, whereas compatible data/column additions preserve `effective: true`.

A product that supplies spreadsheet tools can set `excludedCatalogSkills: ['xlsx']` in `brand.config.ts`. This removes the skill from the catalog and its install commands. It leaves previously installed skills, user imports and tool approvals alone.

For a private workspace package with a Rust Wasm module, edit [`extensions/packaging.mjs`](extensions/packaging.mjs). Paths use forward slashes relative to the desktop app root.

```js
export default {
  firstPartyPackages: { '@example/sheets': '../packages/sheets' },
  rustWasm: ['../packages/sheets/vendor/sheets_bg.wasm'],
};
```

- List only reviewed private packages you own. The license report matches both package name and directory. Packages under `node_modules`, dependencies of a workspace package and packages with declared third-party licenses remain subject to license checks.
- The license report also covers packages that a dependency already contains in its built files. When `bun run package` stops with `License gate: <package> is not resolvable from <file>`, `<file>` contains `<package>` and your install does not have it. Add `<package>` as a dev dependency, so its license text gets into the notices. With the SDK from npm, `@byok-sdk/worker` contains `@juicesharp/rpiv-config` and `@juicesharp/rpiv-i18n` 2.15.0 without depending on them.
- Some dependencies contain other packages and ship no source map that names them. `scripts/package/embedded-packages.mjs` lists what a review found in each one, for one version. When `bun run package` stops with `License gate: what <package>@<version> embeds is not reviewed`, your install has another version. Install the reviewed version, or read what the new version contains from its published source and update the entry and `embedded-license-texts.mjs`.
- Import the listed file from the extension and pass the embedded bytes to the module's synchronous initializer. Keep the SDK's `import.meta` checks. Place `crates.json` (an array of `{ name, version, license }` entries) and `THIRD_PARTY_NOTICES.txt` beside each binary. Include a `Rust crate <name> <version>` line followed by `License: <SPDX expression>` and the complete license texts for every crate. Packaging checks the crate licenses and includes the notices for each bundled module.
- Run the role using `node dist/host/host.cjs <role>` after `bun run build:host`, then test the packaged Host with the same role and inspect the distributed notices. For a self-hosted macOS CI runner, pass its isolated test keychain as an absolute path in `BYOK_CI_MACOS_KEYCHAIN_PATH` with `CI=true`. Keep that override out of shipped builds.

### Test builds beside the installed app

A development or test build uses the same local identity as the installed app on the same OS user: the same Host data, SDK store, device enrollment and OS credential entries. Running it as the installed app's user can change that app's data. "Start fresh" in a test build, for example, clears the installed app's device enrollment, and that cannot be undone.

Give the test build its own local data profile with `BYOK_PROFILE=<name>`. Start it so the variable provably reaches the Host: package the app (`node scripts/nsh.mjs package --out <new-dir>`) and run its runner directly from a terminal, `BYOK_PROFILE=<name> <new-dir>/<productName>.app/Contents/MacOS/<runner>` on macOS. The runner starts the Host with its own environment, with only a fixed list of runtime variables removed (`native/byok-shell/src/env.rs`). `bun run dev` hands the app to the external `nsh` program, and the repository does not show that its dev session passes the variable on, so do not rely on it for isolation. A profile is 1–32 lowercase letters, digits or hyphens. It gives the build its own Host data folder and SDK store (`<productName>-<name>`, `~/.byok/<productId>-<name>`), its own device enrollment, and its own OS credential prefix (`com.byok.keys.profile.<name>`). The product's display name stays `brand.productName`. Without `BYOK_PROFILE`, every path and credential entry stays as before.

- Product code that opens the OS credential store passes the profile's prefix: `platformSecretStore({ secretServicePrefix: hostIdentity(brand).secretServicePrefix, ... })`, with `hostIdentity` from `src/host/identity.ts`.
- A profile does not choose which backend a build talks to. Keep that in its own product setting.
- Limits: the native shell's own folder (logs, updater state, the macOS host clone) is shared, so run a profile from the package folder and do not install it as a second app. The widget MCP server is started by the agent runtime, which does not pass `BYOK_PROFILE` on; an extension's `createExtensions` must not read local storage in that role. The inbound MCP stdio command that the app lists for external clients does not include the profile either.

## 3. Your SaaS as the roster and history authority

Two SQLite files under `<hostStorageRoot>/host/` hold everything:

- `store.sqlite` (`src/host/store/store.ts`) has what the owner sets and makes: the Bots with their role, model, tools and skills, and the reports, widgets, pages, channels and files.
- The file of the Host has the threads, turns, answers, questions, cards, rules and routines, as rows of `@byok-sdk/bot-collaboration`. The app reads them through `Views` and changes them through `BotsHost.command` (`src/host/bots/contract.ts`).

To make your SaaS the authority for the Bots, replace the calls behind `Roster` (`src/host/bots/roster.ts`). It is the one way to change a Bot, and it keeps these rules:

- **Your roster first, then the Host.** A change is written to the roster, and then the Host hears of it. `repair()` runs at every start and does the second part again after a crash.
- **A start names what it was based on.** The Host keeps a digest of each Bot (`desktop.stamp` in `src/host/bots/rows.ts`), and a turn does not start when the Bot has changed since its place was chosen. So call `Roster.changed` after every change that a start depends on.
- **A new Bot only suggests work** until its mode is set, also when the app closes in between.

`HostStore` is synchronous (`DatabaseSync` of `node:sqlite`). A remote roster needs a local copy that your sync writes, because the start of a turn and every look at the board read it without waiting. When the sync fails, show the error and keep the last copy. Do not let a user edit that copy as if it were the roster.

To show the history in your SaaS, listen to `TurnLog.onEnded` (`src/host/bots/contract.ts`). It tells each turn once it has ended, with the answer that the owner sees. It can tell a turn again after a restart, so write by the id of the turn. Do not show an answer from any earlier point.

### Optional product tools

The reference `extensions/host.ts` registers Market data through `runArgvRole` for MCP re-entry and
`createExtensions` for the toolset and its trusted snapshot sources. Replace the entire file with
`export default {};` to omit the product extension, or supply your own declarations. Keep the command,
toolset and snapshot sources together. The supervisor starts without arguments. An unclaimed
command exits with status 1. For localized labels and descriptions, define
`productToolset.<id>.label` and `productToolset.<id>.description` in `nsh-app/brand/locales/`.
Untranslated rows use the text from the Host.

A new selectable default fills an available slot on each existing Bot once. Omit `defaultSelected`
or set it to `false` for an opt-in toolset. Promoting it to a default while it remains installed
seeds it once. Turning off a default preserves existing choices. Removing an observed selectable
toolset detaches even a manual selection before new work starts. Frozen work keeps its requirements.
Reinstalling the extension requires existing Bots to opt back in. New Bots receive declared defaults.
When upgrading an older fork, start the updated Host once with any opt-in tools still present before
removing them. It cannot infer the ownership of an unknown ID after the declaration is gone.

### Try a read-only extension in a disposable fork

Use Node 24.22.3 or later. From the app directory run the preview, strict typecheck, and two extension tests.
You can also copy just `extensions/{inspect,starter}.ts` and the two `extensions/*.test.ts`
files into an empty project with that directory layout. In the standalone project set
`"type": "module"` in `package.json`, then install the SDK packages, runtime schema dependency, and
TypeScript/test tooling:

- **From npm:**
  ```sh
  npm install @byok-sdk/device@0.57.1 @byok-sdk/host@0.57.1 zod@4.6.7
  npm install --save-dev vitest@5.1.0 typescript
  ```
- **From offline release tarballs** (pass the required `@byok-sdk/*` `.tgz` archives from your `packages/` directory together so npm resolves `@byok-sdk/*` workspace dependencies locally without overrides):
  ```sh
  npm install ./packages/byok-sdk-device-0.57.1.tgz ./packages/byok-sdk-host-0.57.1.tgz ./packages/byok-sdk-kernel-0.57.1.tgz ./packages/byok-sdk-wire-0.57.1.tgz ./packages/byok-sdk-store-0.57.1.tgz ./packages/byok-sdk-runtime-0.57.1.tgz ./packages/byok-sdk-platform-0.57.1.tgz zod@4.6.7
  npm install --save-dev vitest@5.1.0 typescript
  ```

> Note: npm 11 may warn about skipped install scripts on optional native packages (`koffi`, `protobufjs`); that does not affect this trial.

Run the preview CLI, strict TypeScript 7 check, and Vitest suite:

```sh
node extensions/inspect.ts
node extensions/inspect.ts --stdin <<'JSON'
[
  {"extensionId":"feishu","id":"save","location":"device","protocol":"cli","custody":"device","effect":"write","needs":["filesystem","renderer"],"recovery":"confirm"},
  {"extensionId":"feishu","id":"save","location":"device","protocol":"cli","custody":"device","effect":"write","source":"user","enabled":true,"available":true,"environment":["filesystem"],"grants":{"person":true}}
]
JSON
npx tsc --noEmit --strict extensions/starter.ts
npx tsc --noEmit --strict --allowImportingTsExtensions extensions/inspect.ts extensions/*.test.ts
npx vitest run extensions
```

`@byok-sdk/device/mcp-server` preserves Node type references
in its declarations, so [`starter.ts`](extensions/starter.ts) compiles standalone under TypeScript 7 without
manually installing `@types/node` or passing `--types node`. It imports the desktop Host extension types
(`DesktopHostExtensions`, `HostExtensionContext`, `HostArgvRoleContext`) from `@byok-sdk/device`, the stdio
MCP server runtime from `@byok-sdk/device/mcp-server`, and the schema-free capability declaration helpers
(`declareReadToolset`) from `@byok-sdk/host`. Passing `--allowImportingTsExtensions`
is needed only for the direct `.ts` relative imports in [`inspect.ts`](extensions/inspect.ts) and the test
files.

The default preview simulates a person allowed to look up renewals. The second command reports
`missing-renderer` and `missing-cli` for a document export. The device owner can install the PDF
renderer and vendor CLI. Add `"renderer"` and `"cli"` to `environment` to simulate that fix. The person
is ready. The Bot and routine still lack their own grants. A preview performs no vendor operations.

Supply only plain metadata (`@byok-sdk/host`). The output includes the two public logical IDs.
Keep account identifiers, credentials, commands and connection files out of the input. Malformed input
exits 2 without echoing the rejected value. At execution the Host must check the real caller, account,
target, task and current authorization. A connected user tool stays on its own task gateway.

To exercise the [sample](extensions/starter.ts) directly without the full desktop app, run a **standalone
stdio MCP smoke check** via `runArgvRole({ args: ['example-renewals-mcp'] })` (or call `handleRenewals` in code;
[`starter.test.ts`](extensions/starter.test.ts) also verifies `AbortSignal` cancellation on `handleRenewals`):

```sh
node --input-type=module -e "import extension from './extensions/starter.ts'; process.exitCode = await extension.runArgvRole({ args: ['example-renewals-mcp'] });" <<'NDJSON'
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"smoke","version":"1"}}}
{"jsonrpc":"2.0","method":"notifications/initialized"}
{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"renewals_due","arguments":{"days":7}}}
{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"renewals_due","arguments":{"days":0}}}
NDJSON
```

`tools/list` returns `renewals_due` (`readOnlyHint: true`, `openWorldHint: false`), `{"days":7}` returns
only `DEMO-01`, `{"days":0}` returns JSON-RPC `-32602`, and closing stdin exits `0`.

To run the [sample](extensions/starter.ts) as the product in a **disposable desktop fork**, replace
`extensions/host.ts` with `export { default } from './starter.ts';`, then run `bun run build:host`.
This replaces the reference Market data extension. Select Renewal demo for one Bot and approve the
read when prompted. `renewals_due` with `{"days":7}` returns only `DEMO-01`. No account is needed.
Restore the original export and rebuild to remove the demo. Its ID stays on already frozen work.

### Verified finance widgets

Declare each trusted data producer in `extensions/host.ts` through the Host composition option
`snapshotSources`, for example `[{ toolsetId: 'research', server: 'quotes', tool: 'get_history' }]`.
Use a product-reserved toolset. The Host matches the frozen task binding
and the exact server and tool on every render. Only register tools that supply their own data.
A read permission alone does not establish a source. The reference extension registers only
Market data tools that supply a widget projection. See [ADR-068 D3.3](../../docs/adr/ADR-0068-gen-ui-a2ui.md).

## 4. Following SDK upgrades

Each SDK release has a Host upgrade guide in `docs/releases/host-upgrade-<version>.md`. Upgrade one release at a time and work through its guide as a checklist:

1. Bump every `@byok-sdk/*` dependency to the same exact version, `@byok-sdk/bot-collaboration` included.
2. For each section of the guide, decide whether it touches this app. Sections that always touch it: store compatibility (the Host prechecks `inspectDaemonStores`, `inspectSqliteStore` and `inspectProviderProfileStore` at start and migrates a keys store only on `migration-required`), Pi and packaging (`resolveSdkHosting`, the SEA helper re-entry), runtime environment policy, and anything under "Bot collaboration". Record your decision for each section in your upgrade PR.
3. If the guide changes `@byok-sdk/bot-collaboration`, check `src/host/bots/` and your own `confirmableExtensions` against it.
4. If you change the bridge, raise `BRIDGE_VERSION` in `src/bridge/protocol.ts`. A shell and a Host of different versions refuse each other on purpose.
5. Run the app's typecheck and tests, then the package smoke on macOS, Windows and Linux before you release.

A refused store, or a device enrollment the embedded server refuses, stops the Host with its reason. The app never repairs a store on its own, so an upgrade that changes a store contract needs its migration step in that release. The window shows the reason and offers diagnostics export, the restore below, and start fresh. Start fresh moves the stores aside, clears the old device enrollment, and restarts as a new device.

## 5. Shipping updates

The template ships the update client (`nsh/updater`, driven by `nsh-app/ext/byok-nsh-adapter/src/updater.rs`, ADR-052 D5) and no update server.

- **Automatic updates, on by default.** Set the feed and key below and your app updates itself (#2929): shortly after start and every 4 hours it checks your feed, then downloads and verifies an update it can install while the app keeps working. The sidebar then shows the new version with one **Restart and update** button; installing always waits for that press (ADR-052 D5). Users can turn this off in Settings › Updates › **Update automatically**, and can still check by hand. An update the app cannot install in place (for example an AppImage) is not downloaded: the notice links `brand.releasePageUrl`.

- **Feed.** Set `BYOK_UPDATE_FEED_URL` and `BYOK_UPDATE_PUBLIC_KEY` (the Ed25519 public key) together when you package (`bun run package`); one without the other fails the build, and without both the build has no updater. The app reads `<feed>/latest.json` and `latest.json.sig` and checks the signature with that key, so sign each `latest.json` with the matching private key, which never ships in the app. Upload the update archives that packaging writes beside the installers to any static HTTPS host, and upload `latest.json` and its signature last, because a client reads them to find the archive.
- **Install.** When an update is ready, the app waits for the user's Restart and update, stops the Host, copies the current stores to `<hostStorageRoot>/host/snapshots/<version>/`, writes a completion marker last (only the latest complete snapshot is kept), and only then installs. If the snapshot fails, nothing installs and the Host starts again on the current version. An install the app cannot do in place links `brand.config.ts` `releasePageUrl` instead.
- **From the SDK 0.57.** The first start of the new version takes over the data of a 0.57 user once: Bots, their files and memory, reports, pages, widgets, channels, watches, connections, AI accounts with their settings, and paired phones. Chats, topics and routines do not move, and every Bot only suggests until the user lets it act alone. Nothing is deleted. Set `brand.config.ts` `versionsOn057` to every version of your app (`nsh-app/nsh.json` `version`) that you released on 0.57, or to `[]` when there was none. When the updater of 0.57 has made no snapshot, as after an installation by hand, the first start makes one under each of these versions, because 0.57 looks for a snapshot under its own version only. Without a snapshot and without a version in the list the app takes nothing over and shows its panel.
- **Rollback.** Install the previous version again. When its Host stops on the newer data, the window offers "Restore data of version …" from that version's complete snapshot. The restore stops the Host, moves the current stores aside, copies the snapshot back and restarts. A Host that runs on the current data gets no restore offer. The snapshot is the only rollback; there is no automatic downgrade, and a partial snapshot is never offered.
- **Signing.** `node scripts/nsh.mjs package --sign` reads the environment only: macOS `CSC_NAME` (a Developer ID Application identity) and `BYOK_NOTARY_PROFILE` (a `notarytool` keychain profile); Windows `BYOK_WINDOWS_CERT_SHA1` (a certificate thumbprint in the user store). On macOS, `--sign` signs, notarizes and staples the `.app` before placing it into the `.dmg` and the update `.tar.gz`, then signs, notarizes and staples the `.dmg`, so offline Gatekeeper checks work on the installed app and updates as well as the disk image. Without `--sign`, macOS signs ad hoc and Windows stays unsigned, which is enough for CI but not for users. Packaging checks that `koffi.node` keeps the SDK's pinned SHA-256, because the SDK refuses a modified addon.

## Known limits

- The packaged Host is a Node SEA, so Pi cannot run background subagents or workflows. Such a request fails the Turn with `pi_background_unavailable`, and foreground subagents work (#1499 R2).
- Linux has no login item (`settings.loginItem` reports `supported: false`).
- The roster, history and Host run on the user's device. A remote Host variant is outside this template.
