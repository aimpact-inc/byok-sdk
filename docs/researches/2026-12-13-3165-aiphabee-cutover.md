# AiphaBee desktop cutover rehearsal (#3163, #3165)

A disposable Linux x64 clone of AiphaBee `3161c9b5` ran its product tests against both SDK
`v0.52.0` and a local 0.53 candidate. The candidate used the desktop template at `5aceb47f7`,
Node 24.22.3 and Bun 1.4.5. The SDK PR carries the upstream changes only. AiphaBee still needs
its own port, validation against a released tag and platform packaging checks.

## Repeating the rehearsal

1. Keep the original app and lockfile together. In an isolated copy with the parent workspace
   installed, run `bun ci --ignore-scripts` and `bun run test aiphabee --maxWorkers 2` in
   `desktop/`. Save all downstream packages being changed, including finance projections.
2. Stage a fresh desktop template and reapply the product files and brand overlays. Install the
   local release dry run's SDK tarballs with matching transitive overrides. Replace the old
   UI runtime dependency with the candidate template's dependencies. Run
   `node_modules/.bin/byok-agent upgrade check --from 0.52.0 --json`.
   This build reported 26 distinct breaking entries, all with matching headings in the generated
   Host upgrade guide, and eight additive entries. Exit 2 required action. Nine installed SDK
   packages resolved to 0.53.0. The desktop did not install cloud-dataplane.
   Repeating with `--from 0.53.0` returned `pass` for the installed versions.
3. In [the product extension](../../examples/desktop-bot-app/extensions/host.ts), dispatch the
   product's two child commands in `runArgvRole`. Build the account, inbound MCP, meter and Bot
   toolsets in `createExtensions` with the resolved helper executable, entry and native asset root.
   Supply `snapshotSources` for the exact product toolset, server and approved finance producers.
   Exclude the bundled `xlsx` skill in the brand config. Map each shipped private workspace by name
   and path and declare the Excel Wasm binary in
   [the packaging extension](../../examples/desktop-bot-app/extensions/packaging.mjs).
4. Run the same product tests and `bun run typecheck`. For a standalone copy, vendor the matching
   `scripts/testing/host-turn.ts` and market-data test fixture pair and adjust three test imports.
   This copy excluded `src/host/notion/notion.test.ts` from typechecking because it imports three
   private client sources. Keep that test in SDK CI. See the [fork guide](../../examples/desktop-bot-app/FORKING.md).
5. Run `bundleHost` from `scripts/package/bundle-host.mjs` for `cjs` and `sea` in separate
   empty directories. Pass the SEA metafile and output directory to `hostLicenseInventory` and
   `licenseReport`. Run the two product commands under each artifact in a temporary home.
   Send MCP `initialize`, `notifications/initialized`, `tools/list` and `tools/call` over stdio.
6. Stop the candidate. Restore the saved desktop and finance package together, reinstall with
   the old lockfile, check `git diff --quiet HEAD -- desktop packages` and rerun the baseline tests.

## Observations

| Check | Result |
| --- | --- |
| Product tests | Baseline 62/62. Before adapting the fork, 59/62. Ported candidate 63/63 in 11 files, including one new refusal case. Rollback 62/62. |
| Registration | Three additional factory checks passed with mocked platform selection and memory custody. macOS and Windows selected account and meter. Linux retained its existing no-account behavior. |
| Product behavior | Offline device-code and credit tests, encrypted remote relay, workspace RPC, inbound and locked Bot finance, and Excel passed. No live account, external data provider or hosted service was exercised. |
| Packaged commands | CJS and Linux SEA each listed 39 finance and four Excel tools. Both produced a relative-trend snapshot from supplied price rows and wrote an Excel formula whose inspected result was 7 for 3 + 4. |
| License gate | Seven declared private packages initially left three refused. After verifying ownership and listing all ten explicitly, 173 third-party packages had zero refusals. The inventory included the Excel Rust Wasm notice. |
| Rollback | Tracked desktop and workspace package sources matched the original commit and the restored dependency tree included UI runtime 0.52.0. |

The three initial failures exposed product migration work. New Bots need an explicit autonomy
choice. The finance tests now use same-task snapshot resolution, gen-ui widget admission and
`composeReport`. The test port supplied source-bound subjects to single-security projections,
omitted a projection when the subject was absent and removed model-authored security codes.
Confirm the actual provider supplies the required identity before enabling these projections.
The product also needs localized role starters and the updated TypeScript library target.

## What the counts measure

Compare each template file byte-for-byte with its counterpart in the staged desktop, then
regenerate the `UPSTREAM.json` categories locally. No template path was missing. These are
candidate counts. The downstream tag checker requires a published tag and exact registry pins.

| Category | 0.52 | Staged 0.53 |
| --- | ---: | ---: |
| Changed upstream files | 49 | 36 |
| Of which under `src/host/` | 8 | 3 |
| Of which under `scripts/package/` | 5 | 0 |
| Product-only files | 54 | 50 |
| Vendored upstream files | 11 | 13 |

The three remaining Host changes are test fixture imports. The two extension files count as
changed. The overall delta also includes three native branding overrides made redundant by SDK
product constants and two UI test paths absent from the new template. Recheck the associated
UI behavior separately. The four product-only removals were the two obsolete notice and CI
keychain helpers and their tests. Before removing downstream keychain routing, change macOS CI
to set `CI=true` and `BYOK_CI_MACOS_KEYCHAIN_PATH` to the dedicated absolute keychain path.
Check isolation on the runner before any sign-in test.

This rehearsal covers the application and dependency rollback. A live rollback also requires
the matching pre-upgrade data snapshot. For schema 15, retain that snapshot before explicit
**Start fresh** to schema 18, re-pair and reconfirm permissions. Never open the new store with
the old executable. Signed installers, native keychain custody, macOS and Windows packaging,
the NSH UI suite and performance comparisons remain outside this run.

## Separate data rollback drill

A second fixture used the actual AiphaBee `3161c9b5` HostStore and HostLedger modules with
synthetic Bot, room and input records, a v2 permissions file and in-memory credentials.
The 0.53 precheck refused the schema 15 store unchanged. After a snapshot and one explicit
**Start fresh**, the new Host opened an empty schema 18. For each of `store.sqlite`, `k8.sqlite`
and `permissions.json`, the SHA-256 digest in both the moved-aside data and the retained snapshot
matched the original. Opening a restored copy in the 0.52 Host returned the original Bot and room
roster. This checks local file recovery. It does not transfer prior conversations or authorizations
into 0.53 or test a live account, OS keychain or the packaged recovery UI.

Re-run the [Host tests](../../examples/desktop-bot-app/src/host/host.test.ts) and
[conversion tests](../../examples/desktop-bot-app/src/host/store/migrate-18.test.ts) before
selecting a release. Only schema 17 has an automatic converter. A populated Notion or CLI receipt
table missing the saved revision blocks conversion. Review the
[upgrade instructions](../releases/host-upgrade-0.53.0.md#desktop-host-store-moves-to-schema-18-2975) for reports that cannot be admitted in schema 18.

## NSH Design rehearsal

On 2026-12-13 the rehearsal was repeated with AiphaBee
[`bbcb968df`](https://github.com/Ancienttwo/aiphabee/tree/bbcb968df237e30ed915678815eda49775c17026/desktop)
and the tree of SDK [`9112149e8`](https://github.com/aimpact-inc/byok-sdk/commit/9112149e82a60f954e62b108e9002070e8d226b8).
The local merge of `0641cb7aa` and `1e2c9392e` produced the same Git tree
(`e95a4eefc7b07dd1be0f5361576d2720b0e6888c`) as that merge of #3173.
From `9a3268d13` to `4cade385b`, #3153 and #3176 changed 138 desktop paths,
17 mobile paths and five CI scripts. Neither `packages/` nor `docs/releases/next/` changed in that range.
The later AiphaBee [`022fb50c`](https://github.com/Ancienttwo/aiphabee/tree/022fb50cce29c0dd191c8172739411bd5e690cee/desktop)
and `bbcb968df` share the same `desktop/` tree (`c5f9e99d7`).

**What to keep for cutover.** Use the NSH Design template from the release tag. Retain the
[product's brand checks](https://github.com/Ancienttwo/aiphabee/blob/bbcb968df237e30ed915678815eda49775c17026/desktop/aiphabee/UI.md#select-list-width)
and the [three remote report cases](https://github.com/Ancienttwo/aiphabee/blob/bbcb968df237e30ed915678815eda49775c17026/desktop/aiphabee/remote-bridge.test.ts).
The locked UI package still needs a solution for the permissions popup. All changes below were
in disposable copies. AiphaBee's checkout, registry pins and SDK release artifacts were untouched.

### Packages and product tests

1. On Linux x64 with Node 24.22.3 and Bun 1.4.5, run `bun ci`, `bun run build`,
   `bun run check:api-surface`, `bun run check:version-authority`, `bun run check:release-graph`
   and `node scripts/release/check-upgrade-manifest.mjs` at the SDK root. The API check matched
   ten goldens, the release graph had ten 0.53.0 packages, and the manifest check covered 3,644
   items. In `examples/desktop-bot-app`, `node --test --test-concurrency=1 scripts/nsh.test.mjs scripts/package/*.test.mjs`
   passed 57/57.
2. Pack the ten built workspaces locally with `bun pm pack --ignore-scripts`. Repeat the port
   above in a new copy with matching local overrides. Retain the product brand, take the SDK
   `nsh.json` dependency set and `nsh.lock`, and keep the finance projection and Excel overlay.
   The installed desktop resolved nine SDK packages to 0.53.0. The upgrade check from 0.52.0
   refused with 26 breaking entries and reported eight additions. This was the expected stop
   before acknowledging migrations.
3. Compare each tracked SDK desktop path to the staged copy byte for byte, including local
   manifest changes. All 674 paths were present, 35 differed, three under `src/host/` (test
   imports) and zero under `scripts/package/`. The drop from the earlier trial's 36 to 35
   includes the loss of `nsh-app/src/ui/select.tsx`. Its product requirement survives.
4. Run `bun run typecheck` and `bun run test aiphabee --maxWorkers 2` in each desktop.
   A separate 0.52.0 control at `bbcb968df` passed both typechecks and 65/65 product tests.
   The staged product includes an additional finance case. Compare the same 66 cases below.
   The earlier port left 12 type errors in `aiphabee/remote-bridge.test.ts` and passed 63/66
   product tests. The three cases added by AiphaBee #2636 used the old widget write signature,
   report payload and block identifier. Adapting just that test file passed both TypeScript
   projects and 66/66 tests. The standalone typecheck still excludes the SDK-only Notion test
   described above. This used an in-process relay and simulated accounts.

Use `writeRenderedWidget` to seed the report and compare the remote response with the restored
`ReportSurfaceRead`, including the spec, summary and binding digest references. Use
`componentId` for `thread.retryReportBlock`. The old fixture fabricated a failed first attempt.
The new test used the `w04` price trend with one missing volume, then a failed provider rerun,
then a complete snapshot. It checked revision and content after reconnect, refusal without
a provider, one rerun for two overlapping requests, an unchanged sibling, no extra retry of a
ready chart and no new Turn or model start. This verifies the bridge with a controlled rerun.
Real provider retries still need a separate check.

### Linux bundles and notices

Use the unchanged [Host bundler](../../examples/desktop-bot-app/scripts/package/bundle-host.mjs)
with the product packaging extension, the official Node distribution including its license, and
each dependency at its `nsh.lock` revision. Run both Host outputs over stdio in separate temporary
homes. CJS (44,228,399 bytes) and SEA (171,183,296 bytes) each listed 39 finance and four Excel
tools. Both computed `relative_trend` from supplied rows and wrote and inspected a workbook
whose sum was 7. Sizes describe this build only.

For the SEA metafile, `hostLicenseInventory` and `licenseReport` counted 173 third-party
packages, ten first-party packages and one Wasm notice with zero refusals. The
[TSX checks](../../examples/desktop-bot-app/scripts/package/license-gate.mjs) covered
`gen-ui@0.1.2` and `nsh-design@0.1.1`. The partial notice output included gen-ui, NSH Design,
Lucide icons and Excel Wasm. Rust crates and system libraries were outside this check.
Run the complete installer license gate on each platform before accepting a product build.

### Brand regression

Use the [pinned NSH 0.9.0](../../examples/desktop-bot-app/scripts/nsh-pin.json) Linux headless
runner. Make separate minimal apps for the 0.52 product and the staged product. Copy their
`assets/`, `brand/`, `src/ui/` and `src/brand/`, retain the product theme and include only
the UI dependency needed by each app. Point `App.tsx` at the select fixture and run `nsh test .`.
The two brand test files were byte-identical across runs. Each suite has 12 UI tests from its own
template plus the two product tests. The fixture uses the macOS layout setting on Linux.

| Copy | UI and brand tests | Option row / trigger (pt) |
| --- | ---: | ---: |
| AiphaBee 0.52 | 14/14 | 134 / 89 |
| 0.53 template with locked `nsh-design@0.1.1` | 12/14 | 79 / 89 |
| Same lock, import `Foreground` via `../ui/index.ts` in the button fixture | 13/14 | 79 / 89 |
| Same import plus a **local diagnostic copy** of NSH Design with the former `min-w-36` popup class restored | 14/14 | 134 / 89 |

The button fixture previously imported the deleted `../ui/utils.tsx`. The public UI entry
already exports `Foreground`. A separate logging copy of the select test returned the widths
above on three runs per configuration. The product requires a 9rem popup with an option row
at least 134 pt wide and wider than the trigger. Keep both assertions. The diagnostic copy
isolates the width change. Keep the dependency pinned for the rehearsal and avoid a private UI fork. Recheck the
actual lock and permissions menu in signed builds. This rehearsal did
not test native keychain isolation, real accounts, historical data migration or release signing.

### Published packages and tag

On 2026-12-13 at 18:21 Taipei time, npm reported `latest=0.53.0` for all ten
[release packages](../../scripts/release/registry-expectations.json). Download each
`dist.tarball` and check SHA-512 against `dist.integrity`. All ten matched. Nine archives
matched the local packs byte for byte. The published client added only two macOS binaries,
a Windows binary and their manifest under `dist/native/agent-memory-fs/`. This checks
registry bytes and the local rehearsal. It does not compare them with the CI archive.

In a fresh copy of the staged desktop, replace the SDK file references with exact 0.53.0
pins and remove all SDK overrides. Run `bun install --ignore-scripts` then
`bun ci --ignore-scripts`. The lock matched all nine installed SDK package digests.
Both typechecks and 66/66 product tests passed. Linux CJS and SEA both passed the finance
and Excel checks above, with the same partial license inventory. The two brand findings
remain open for the shipping product.

Run `npm run update:byok -- --version 0.53.0` in the unported 0.52.0 control.
The [updater](https://github.com/Ancienttwo/aiphabee/blob/022fb50cce29c0dd191c8172739411bd5e690cee/scripts/update-byok-sdk.mjs#L44-L56)
first stopped because the new Git tag was absent. At 18:26 the
[release](https://github.com/aimpact-inc/byok-sdk/releases/tag/v0.53.0) appeared and
`v0.53.0^{commit}` resolved to `9112149e82a60f954e62b108e9002070e8d226b8`. Running the
same command then reported exactly the 26 distinct migration IDs returned by the published
CLI, with no extras. Both stops preserved the SHA-256 digests of the desktop manifest,
lock, `UPSTREAM.json` and installed client manifest. No migrations were acknowledged and
the downstream checkout stayed on 0.52.0.

### Extension package boundary

In a network-disabled Ubuntu 24.04 container, mount only the ten locally packed SDK archives,
the public README, fork and upgrade guides, and Node. Unpack each archive in a new directory.
Inspect `package/package.json` exports and enumerate the files. The 0.53.0 archives expose
`@byok-sdk/client/mcp-server` and its HTTP subpath. None contained `extensions/starter.*`,
`extensions/preview.*` or `src/host/launch.ts`.
The [#3172 starter](https://github.com/aimpact-inc/byok-sdk/blob/282605d19bc04b605a7447e829dacf37ba7feb9f/examples/desktop-bot-app/extensions/starter.ts)
uses that relative Host type and a sibling preview module. The
[earlier test](https://github.com/aimpact-inc/byok-sdk/blob/282605d19bc04b605a7447e829dacf37ba7feb9f/docs/researches/2026-12-13-3166-extension-preview.md#template-checks)
included template sources. This inventory only checks the current delivery boundary.
S4 and S6 still require independent authors to run the trial distribution without a checkout.
