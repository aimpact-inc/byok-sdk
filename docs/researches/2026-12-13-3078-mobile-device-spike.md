# #3089 / #2849: NSH phone shell, foreground reconciliation and K-line, measured record

- **Date**: 2026-12-13
- **Tracking**: [#3089](https://github.com/aimpact-inc/byok-sdk/issues/3089) (device spike), [#2849](https://github.com/aimpact-inc/byok-sdk/issues/2849) (nsh-kline / fin-ui on real phones), parent [#3078](https://github.com/aimpact-inc/byok-sdk/issues/3078) and its open device-run list [#3078 comment 7624030500](https://github.com/aimpact-inc/byok-sdk/issues/3078#issuecomment-7624030500).
- **Base**: byok-sdk `main` `611355ae3dd46bf2210d2bebf31106da9eae0b17`.
- **Verdict**: no physical phone was reachable on 2026-12-13. The iPhone 14 (iPhone14,7) was paired but unavailable, and `adb` listed no Android device. Every device row below is therefore `unverified` with that blocker. The phone shell, the report summary and both foreground-reconciliation cases pass against a headless mock Host. The WebCrypto suite and the #3090 phone-ID vector pass in hardened headless QuickJS. The engine accepts a compressed P-256 point; the #3090 core rule refuses it before import. In the iOS simulator (not a device), the scripted shell and K-line steps pass in light and dark (§6).

## 1. What was run, and where

The sample app was disposable and lived outside the repository (`/private/tmp/byok-3089-sample`). It is a TSX app on NSH 0.9.0 with four nshm dependencies taken by `path` from clones checked out at the pins below. Nothing from it is committed. The mock Host is a set of stateful `nsh test` network routes on one origin (`https://mock-host.invalid`). It runs only inside the tests and is not a byok daemon or Host. No Host, daemon, real adapter, login shell, Keychain or model was used.

| Component | Pin |
| --- | --- |
| NSH CLI and crates | 0.9.0 = [`24aaed6`](https://github.com/longbridge/nsh/tree/24aaed6cad66d4456cbaae5145694dd9c1aafae0) (`nsh --version`: `nsh 0.9.0 (24aaed6)`) |
| nsh-longbridge | [`a1b62cce38f403fa4b6f5305f3e892d0e0472b12`](https://github.com/longbridge/nsh-longbridge/tree/a1b62cce38f403fa4b6f5305f3e892d0e0472b12) |
| nsh-icon, nsh-icon-lucide (`sets/lucide`) | [`31dc61fed878d1a493144bce4a9a21ba7b8ea8c8`](https://github.com/native-shell/nsh-icon/tree/31dc61fed878d1a493144bce4a9a21ba7b8ea8c8) |
| fin-ui | 0.3.0 = [`4aeee79a749128faddc52848f2b882cf0280b049`](https://github.com/aimpact-inc/fin-ui/tree/4aeee79a749128faddc52848f2b882cf0280b049) (tag `v0.3.0`; its `nsh.json` pulls gen-ui `v0.1.0`) |
| Phone contract shape | PR [#3124](https://github.com/aimpact-inc/byok-sdk/pull/3124) head `99f4c751275f518d9dfa6138c0c2890eb6188890`, `examples/desktop-bot-app/src/host/connect/phone-contract.ts` (the PR is open; the shape may still change) |
| #3090 vectors | PR [#3162](https://github.com/aimpact-inc/byok-sdk/pull/3162) (open, not on main), branch `feat/3090-direct-channel-core` at `59683e88f452a4b2ec26fdc6cb2ddf36e491c33c` (last change to the vector file), `packages/core/src/__tests__/golden/direct-channel-v1.json`; the `phoneIdentity` vector is unchanged from the copy used here |

Machine: Apple arm64, macOS 26.5 (25F71), Xcode 26.4.1 (17E202), rustc 1.98.1 (Homebrew) for the headless runs and rustup 1.98.1 with `aarch64-apple-ios-sim` for the simulator. Caches were redirected into the sandbox with `NSH_HOME`, `NSH_CACHE`, `CARGO_HOME` and `CARGO_TARGET_DIR`. NSH keeps git nshm checkouts in `~/.nsh/nshms` unless `NSH_HOME` moves them.

| Command (in the sample) | Result |
| --- | --- |
| `nsh check` | exit 0. The first cold run took 6 m 52 s for 4 crates. |
| `nsh build App.tsx` | exit 0, 0 warnings (26.6 KB js) |
| `nsh test App.test.tsx` | exit 0: 5 passed, 0 failed, 2 skipped (§5) |
| `nsh test crypto-probe.test.ts` | exit 0: 1 passed, 0 failed |
| `nsh test device/device.test.tsx` (headless) | 4 failed as designed: `app.screenshot` needs `--target` |
| `nsh test device/device.test.tsx --target ios --device "iPhone 16 Pro"` (simulator, iOS 18.6) | exit 0: 4 passed, 0 failed; 14 screenshots. The cold build of the simulator host took 6 m 01 s on Rust 1.98.1 with `aarch64-apple-ios-sim` |

`nsh test` hardens the runtime ([NSH docs, Hardening](https://github.com/longbridge/nsh/blob/24aaed6cad66d4456cbaae5145694dd9c1aafae0/website/docs/sandbox-and-capabilities.md#hardening)). All headless results are therefore hardened QuickJS, not a device.

## 2. Phone shell on nsh-longbridge (#3089 item 5)

nsh-longbridge has no tab bar or navigation stack. Its `Tabs` is documented as not for navigating between pages, and upstream says phones "are reviewed later". The shell therefore comes from NSH, and nsh-longbridge provides the content:

| Need | Built with |
| --- | --- |
| Bottom navigation | `nsh/mobile` `TabBar` (UITabBar / Material 3 bar) |
| Push and swipe back | `nsh/base` `createNavStack`, `NavStack`, `NavPage` (UINavigationController; Android predictive back) |
| Safe areas | `env(safe-area-inset-*)`; pages of a `NavStack` already sit below their header |
| Pull to refresh | `Scroll` `refreshing` / `onRefresh` (UIRefreshControl; Material swipe-to-refresh) |
| Content | nsh-longbridge `Card`, `Button`, `Badge`, `Alert`, `Empty`; nsh-icon-lucide icons |

Each step shows one primary action: the request page has `Approve` as the only `default` button and `Reject` as `outline`.

Headless results (mock Host, `safeArea: { top: 47, bottom: 34 }`):

- A press on a request pushes its page, and `app.back()` pops it. The stack's route state matches the screen.
- A drag down on the list fires `onRefresh`. `activity.cards` is requested again and the list returns to "Up to date".
- The system `TabBar` is not in the selector model: `id:tabs` matches 0 views headless, and `text:Chart` matches nothing in the iOS simulator. Tests open a tab through `Storage` instead. **Upstream candidate (NSH testing):** a step that chooses a `TabBar` item.

Safe-area padding, the tab bar's look, swipe-back feel and refresh ergonomics are visual and gesture checks: `unverified` on devices (§6).

### Theme tokens under NSH 0.9.0

The brand theme is one file with shadcn/ui semantic colors only (copied from the desktop palette, plus `price-up` and `price-down`). nsh-longbridge's own `Cargo.toml` notes that NSH 0.9.0 refuses some of its default tokens. Adding them unchanged to the app theme gives five `nsh build` warnings ("is no number, ignored"). Two more are read silently as font families. Literal numbers on NSH 0.9.0 give zero warnings:

| nsh-longbridge default | NSH 0.9.0 with the default | Mapped value (0 warnings) |
| --- | --- | --- |
| `radius-xs` = `calc(max(var(--radius) - 8px, 0px))` | warn, ignored | `2` (radius 10 − 8) |
| `scale-active-sm` = a `calc(min(max(…)))` expression | warn, ignored | `0.9` |
| `kbd-tooltip-radius` = `calc(max(…, var(--radius-xs)))` | warn, ignored | `2` |
| `label-font-weight` = `calc(var(--font-weight-medium))` | warn, ignored | `500` |
| `menu-item-match-font-weight` = `calc(var(--font-weight-semibold))` | warn, ignored | `600` |
| `font-weight-medium` = `500`, `font-weight-semibold` = `600` | no warning, but per nsh-longbridge's `Cargo.toml` (source, not measured here) NSH 0.9.0 reads a `font-weight-*` name as a font family ([longbridge/nsh#5169](https://github.com/longbridge/nsh/pull/5169)) | leave unset; text uses `font-medium` / `font-semibold` classes |

Whether the components draw the mapped radii, scales and weights as intended is a screenshot check, `unverified` here. Drop the mapping once the app's CLI is on an NSH release with [longbridge/nsh#5167](https://github.com/longbridge/nsh/pull/5167) and [#5169](https://github.com/longbridge/nsh/pull/5169) (merged 2026-12-09, after 0.9.0).

## 3. Report summary per the phone contract

The phone reads `thread.report` as `PhoneReportRead = Pick<ReportSurfaceRead, 'rev' | 'summary' | 'items'>` (PR #3124 head `99f4c751`). The sample copies that shape and does not import it. Its report page renders only `rev`, `summary.{blockCount, readyBlockCount, degradedBlockCount, asOf}` and `items[].ref`, and needs no surface or spec. Headless: `Revision 7`, `As of 2026-12-12`, `2 of 3 blocks ready, 1 degraded` and the three refs show. PASS against the mock.

## 4. Foreground reconciliation (ADR-0079 D7), headless mock Host

The rule in the sample is: going to `background` marks every card stale. Back in `active`, the app reads `activity.cards` before any card is actionable. A decision whose answer was lost is kept as "Not confirmed by Host". The app never resends it automatically and never shows it as a success; once the Host read succeeds, the user may decide again by hand.

| Case | Steps | Observed | Verdict |
| --- | --- | --- | --- |
| Desktop answered while the phone was backgrounded | open the card (Approve enabled) → `setLifecycle('background')` → mock Host marks it approved → `activity.cards` delayed 1.5 s → `setLifecycle('active')` | "Out of date: waiting for Host", Approve **disabled**, a press is refused. After the read, the card shows "Approved" and the buttons are gone. `activity.approve` requests: **0** | PASS |
| Approve, then the network drops (the Host never got it) | press Approve → route answers `{ error: "offline" }` | "Connection lost before the Host confirmed. Nothing was resent.", no "Approved", Approve disabled. After background → active the read succeeds and the card shows "Not confirmed by Host". `activity.approve` requests: **1** | PASS |
| Approve committed on the Host, answer lost | route commits, then answers `{ error: "connection reset" }` | Same notice, no optimistic success. After background → active the card shows "Approved" from Host state. `activity.approve` requests: **1** | PASS |

Request counts come from `app.requests()`, so "no automatic resend" is counted, not inferred. These are mock-Host results. On a device the same paths depend on real socket teardown and `lifecycle()` timing, which is item 2 in §6.

## 5. Crypto provider in hardened QuickJS (headless)

`crypto-probe.test.ts` runs the same probe the app's Diagnostics tab runs on a phone:

```
PASS phoneId vector
PASS core rule refuses compressed base point
PASS core rule refuses (0,0) off curve
PASS engine ECDH import refuses off-curve uncompressed point
PASS engine ECDSA import refuses off-curve uncompressed point
ENGINE ECDH raw import of compressed base point: accepted
ENGINE ECDSA raw import of compressed base point: accepted
ENGINE ECDH raw import of (0,0) off curve: refused
ENGINE ECDSA raw import of (0,0) off curve: refused
PASS ECDH P-256 derive
PASS ECDSA P-256 sign/verify
PASS HKDF + AES-GCM round trip
PASS HMAC-SHA-256
```

- The phone ID is SHA-256 of the 65-byte uncompressed point (#3090 item 4). The vector `698bea63…cdcc5be` matches.
- NSH's WebCrypto (LLRT, RustCrypto) **accepts a 33-byte compressed point** on raw import for both ECDH and ECDSA. It refuses `(0,0)` and an uncompressed point off the curve. The #3090 core (`derivePhoneIdBytes`, `importP256PublicKey`) checks 65 bytes and the `0x04` prefix before import, so its rule holds on this engine. Any other import path must keep that length check.
- Not run in this sample: the RFC 9180 vectors and `@hpke/core` interop. Main already runs them, with Wycheproof and rust-hpke interop, under hardened NSH QuickJS (#3082, `d0a547f1a`), so the gap is on devices only. The pairing/session vectors do not exist yet (#3090).

The K-line gesture baseline tried headless `app.touch` steps (a hold, a one-finger drag, a two-finger spread). They changed neither the readout nor the axis of fin-ui `KLine`, so both tests are skipped with a note. The cause was not investigated: per NSH's docs, `touch` steps bypass native pans, and fin-ui claims horizontal pans natively. In the iOS simulator the same component pans and shows the crosshair (§6), so a headless baseline is not needed. Gestures are decided on devices.

## 6. The #3078 device-run items

Columns follow the #3078 checklist: command, device, OS, commit, screenshot, verdict. "Device" and "OS" are blank because no device was reachable.

| # | Item | Command | Device / OS | Commit | Screenshot | Verdict |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | ATS / Android cleartext exceptions for `http://` to a Tailscale or WARP IP | `nsh package --target ios …` / `--target android …` with `ios.infoPlist.NSAppTransportSecurity` / `android.usesCleartextTraffic` (§7) | none | NSH `24aaed6` | none | **unverified** on devices: no device. Source/docs: NSH packaging passes `ios.infoPlist` keys (including `NSAppTransportSecurity`) and `android.usesCleartextTraffic` through ([NSH packaging docs](https://github.com/longbridge/nsh/blob/24aaed6cad66d4456cbaae5145694dd9c1aafae0/website/docs/packaging.md#plain-http)). Baseline stays `https`/`wss`. |
| 2 | Crypto provider on device: RFC 9180 vectors, `@hpke/core` interop, direct-channel vectors | Diagnostics tab → Run crypto probe (§7) | none | sample; #3090 vectors from PR #3162 (input row above) | none | **unverified** on devices: no device; pairing/session vectors do not exist yet. Headless hardened QuickJS: suite and phone-ID vector PASS (§5); RFC 9180, Wycheproof and interop already pass there on main (#3082). |
| 3 | Socket in a short (5–15 s) and a long background stay | background the app with the Diagnostics tab open, return, read the lifecycle timeline (§7) | none | sample | none | **unverified**: no device and no `wss` endpoint (the Host remote listener is not built). Headless shows only the app's own rule (§4). |
| 4 | Default `Host` header from `cloudflared` and `tailscale serve` | none | none | none | none | **unverified**: needs the user's tunnel and tailnet; not attempted. |
| 5 | WARP private route: IP or hostname | none | none | none | none | **unverified**: needs the user's Zero Trust org and the Cloudflare One Agent on a phone; not attempted. |
| 6 | `nsh-extra` 0.9 keychain | `ls ~/.cargo/registry/src/*/nsh-extra-0.9.0/src`, features in its `Cargo.toml` | none | crate `nsh-extra` 0.9.0 | none | **Source: no Keychain/Keystore API.** Modules are `camera`, `location`, `photos`, `push`, `share`, `speech`, and no file mentions keychain, keystore or secure storage. The custom `nshm` stays required. Its device storage is tracked in #3153 (at `96d0483de`: host and hardened tests pass, device storage and restart `unverified`). |

### #2849 / #3089 item 6: fin-ui K-line on phones

| Check | iPhone | Android |
| --- | --- | --- |
| Touch pan | unverified (no device) | unverified (no device) |
| Pinch zoom | unverified | unverified |
| Long-press crosshair across panes (price, volume, MACD) | unverified | unverified |
| Vertical page scroll over the chart (fin-ui claims only horizontal pans, `PanActivation::horizontal(8, 10)`) | unverified | unverified |
| Light and dark | unverified | unverified |
| Short and long background resume | unverified | unverified |

**iOS simulator, iPhone 16 Pro, iOS 18.6: not a device result.** Script `device/device.test.tsx`; `nsh test` drives the simulator with its platform input (a drag is a touch drag):

| Step | Observed in the screenshot | Simulator verdict |
| --- | --- | --- |
| Shell: tab bar, push, back, report (light, dark) | UITabBar renders with SF Symbols, and the selected tab uses the theme's `primary`. The bar was not pressed: `text:Chart` matches no view on the simulator either, so tabs were opened through `Storage`. The UINavigationController header shows "‹ Requests" and the title, and content sits below it and above the bar. `Approve` is the only filled button. The report page shows rev, asOf, counts and refs only | pass |
| Pan (drag +220 pt toward older sessions) | the time axis moves from 2026-09…2026-12 to 2026-05…2026-08 and the price axis rescales (70–80 → 80–90); light and dark | pass |
| Crosshair (held finger) | a dashed vertical line runs through the price, volume and MACD panes, with the date tag on the time axis, the price tag on the price axis, and every pane's legend reading the held session; light and dark | pass |
| Vertical drag (−300 pt) starting on the chart | the page scrolls (scroll indicator shown, chart moved up). The chart takes no vertical drags; light and dark | pass |
| Pinch | no scripted multi-touch on a real platform in `nsh test` | not run |
| Pull to refresh, background resume | not in the script (`setLifecycle` is headless only) | not run |

Two findings from the screenshots. First, at 390 pt the first legend line of fin-ui `KLine` is cut at the right edge ("L 72" loses its digits) in light and dark: it neither wraps nor shrinks. Second, the system header's back button keeps the system blue while the tab bar takes the theme's `primary`; an app that wants a brand tint sets `NavPage` `headerStyle.tintColor` / `headerClass` `tint-*`.

Headless, `KLine` renders 240 sessions with its axes and the legend (`C 72.54 -1.43%`, MA, VOL, MACD). That proves only that the component mounts in the app.

## 7. Device runs to do when phones are connected

On an Android phone the scripted checks run as tests. Pinch and background resume have no `nsh test` step on a real platform, so they are manual:

```sh
cd /private/tmp/byok-3089-sample
export PATH="$HOME/Library/Android/sdk/platform-tools:$PATH"   # adb is not on PATH on this Mac
adb devices -l
adb -s <serial> shell getprop ro.product.model; adb -s <serial> shell getprop ro.build.version.release
nsh test device/device.test.tsx --target android --device <serial>   # shell, report, K-line pan, crosshair hold, vertical drag; light+dark screenshots in shots/
nsh package App.tsx --target android --run --device <serial>         # then by hand: pinch, pull to refresh, background 10 s and 5 min, Diagnostics → Run crypto probe
```

`nsh test --target ios` runs only in a simulator. The iPhone needs a signed build installed by hand, then the manual steps:

```sh
cd /private/tmp/byok-3089-sample
nsh package App.tsx --target ios --sign "<Apple Development identity>" --profile <development>.mobileprovision
```

On each phone, in light and dark: switch tabs; open a request and swipe back; pull to refresh; on the Chart tab pan, pinch, long-press then slide across the panes, and scroll the page vertically starting on the chart. Background the app for 10 s and for 5 min, then read the Diagnostics timeline. Run the crypto probe. Record device model, OS version and a screenshot per step.

## 8. Upstream and follow-up candidates

- NSH testing: `TabBar` items are absent from `nsh test`'s selector model, headless and in the iOS simulator, so no step chooses a tab.
- NSH 0.9.x: `calc()`/`min()`/`max()` number tokens and `font-weight-*` names ([#5167](https://github.com/longbridge/nsh/pull/5167), [#5169](https://github.com/longbridge/nsh/pull/5169), merged after 0.9.0). Apps on 0.9.0 need the mapping table in §2.
- fin-ui `KLine`: the first legend line overflows a 390 pt phone width and is cut (simulator screenshots, light and dark). Candidate for the next nsh-kline / fin-ui patch under #2849.
- nsh-longbridge: phones are not reviewed upstream yet. The shell above uses only NSH primitives, so no nsh-longbridge change is needed for it.

## 9. Addendum 2026-12-14: Android emulator (not a device)

Emulator `sdk_gphone64_arm64`, Android 16 (API 36), arm64; NSH 0.9.0 `24aaed6`; nsh-design 0.3.2. No physical phone was reachable, so every device row in §6 stays `unverified`. The probe app was disposable, outside the repository, and used fin-ui 0.5.0 and the vector functions in `packages/core/src/__tests__/support/`.

| Check | Observed | Emulator verdict |
| --- | --- | --- |
| Phone app flow with `byok-keychain` on the real Android Keystore (`device/phone-shell.test.tsx --target android`) | pair, asks, ask detail, bots, thread, report, host, unpair; light and dark | pass, after the fixes in #3239 |
| Pairing across an OS reboot (`adb reboot`, new `boot_id`) | the paired Host and its key fingerprint are unchanged and the app does not return to the pair screen | pass |
| Pairing link in the packaged APK (`am start -a android.intent.action.VIEW`) | opens the pair screen with the code filled in, cold and warm; a malformed code shows an error | pass; the system camera was not tested |
| Crypto: RFC 9180 A.3.1, `@hpke/core` interop, Wycheproof ECDH and AES-GCM, rust-hpke, direct-channel golden and negative vectors | 10 of 10 groups pass | pass |
| K-line pan, vertical page scroll from the chart (light, dark) | the time axis moves to older sessions; the page scrolls | pass |
| K-line long-press crosshair (light) | one line through the price, volume and MACD panes; the legends read the held session | pass |
| K-line pinch, background resume, tunnel rows | none | not run |

The first legend line of `KLine`, cut at 390 pt with fin-ui 0.3.0 (§6), wraps with fin-ui 0.5.0.

## 10. Addendum 2026-12-15: iOS simulator (not a device)

The owner accepted simulator evidence in place of physical phones for this spike on 2026-12-15. The device rows in §6 stay `unverified`; this section does not change them.

iPhone 17 Pro, iOS 26.4, unless a row names another simulator; NSH 0.9.0 `24aaed6`; byok-sdk `63689ed1a`. The probe app is the one in §9. Pinch, crosshair and background rows ran in its packaged build (`nsh package --target ios-simulator`).

| Check | Observed | Simulator verdict |
| --- | --- | --- |
| Crypto: the 10 groups of §9 | 10 of 10 groups pass | pass |
| K-line pan, vertical page scroll from the chart (light, dark) | the time axis moves; the page scrolls | pass |
| K-line pinch with two touches (light) | spreading shows fewer, wider sessions; closing shows more; the page does not scroll | pass |
| K-line long press, then slide (light) | the crosshair runs through the three panes and follows the finger; the legends read the held session; it clears on release | pass |
| Background 10 s and 5 min with an open WebSocket to an echo server on the same Mac | states go `inactive`, `background`, `inactive`, `active`. The app sends nothing while in the background. On return the same socket carries the next message (gaps 9.8 s and 299.6 s), and neither side saw a close | pass |
| Thread message box with the software keyboard open (iPhone 16 Pro, iOS 18.6) | the box sits directly above the keyboard; one tap on Send sends | pass |
| Pairing across a simulator restart (iPhone 16 Pro, iOS 18.6) | the paired Host and its key fingerprint are unchanged | pass |
| Pairing link in the packaged app, cold start (iPhone 16 Pro, iOS 18.6) | after the system's "Open in" prompt, the pair screen opens with the code filled in and pairing starts by itself | pass; the system camera was not tested |
| Phone app flow (`device/phone-shell.test.tsx --target ios`) | four runs on two simulators: three passed 2 of 2. The first run, just after the simulator booted, failed in light mode; its error text was not kept, and two runs on another freshly booted simulator passed | pass, with one unexplained failure |

Limits:

- A simulator does not show when iOS on a phone closes the socket of a suspended app. The app must keep reconnecting and reading the Host state on resume (ADR-0079 D7), whatever this table says.
- Not run: the system camera, the tunnel rows (§6 items 4 and 5), and K-line pinch and background resume on Android.

One behavior to know: an unpaired phone starts pairing as soon as it opens a `byok-remote://v1/pair` link, with no confirmation in the app that names the Host. A link from a web page or a message can therefore ask an unpaired phone to pair with someone else's Host. iOS shows its own "Open in" prompt first, and a paired phone does not show the pair screen.
