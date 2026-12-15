# W11 Live Relay Check: AiphaBee 0.54 Personal Host over `remote-bridge-v1` (#3167)

Path A of [#3167](https://github.com/aimpact-inc/byok-sdk/issues/3167) passed offline with a simulated
`ProductAccountAdapter` ([S5 evidence](./2026-12-13-3167-s5-dual-host-evidence.md)). That record left one
external gap: a real AiphaBee desktop build, the live `remote-bridge-v1` E2EE relay and AiphaBee Web.
[#3165](https://github.com/aimpact-inc/byok-sdk/issues/3165) closed on 2026-12-14 when AiphaBee cut over to
0.54.0 in [Ancienttwo/aiphabee#2655](https://github.com/Ancienttwo/aiphabee/pull/2655) (`a458adadb`, pinned
`v0.54.0` / `cc690a84f`), so this check is no longer blocked. This file is the runbook. Results are appended
below once the owner runs it.

## Target

| Part | Version | Where |
| --- | --- | --- |
| Desktop (Personal Host) | AiphaBee `main` at or after `a458adadb`, byok-sdk `v0.54.0`, Bridge 32, schema 19 | Built locally on the owner's Mac from `desktop/` |
| Worker + relay | `apps/worker` staging (`LocalDeviceRelayDO`, `POST /local/relay-tickets`) | `https://staging-api.aiphabee.com` |
| Web | `apps/web` staging `/bots` | `https://staging.aiphabee.com` |

Staging only. No production account, device or credit is touched.

## Preconditions

Checked on 2026-12-15, read-only:

| Check | Result | Command / source |
| --- | --- | --- |
| Staging Worker is up | `200`, `"environment":"staging"` | `curl https://staging-api.aiphabee.com/health` |
| Relay ticket route is deployed | `POST /local/relay-tickets` → `400`; an unknown `/local/*` route → `404` | `curl -X POST` without a session |
| Web uses the remote bridge | `BotConnectionBar.tsx` and `BotSurfaceGates.tsx` import `lib/remote-bridge`; offline banner with cached view exists | `apps/web/src/components/bots/` on `main` |
| Desktop can target staging | `AIPHABEE_ENVIRONMENT=staging` is read at runtime; `bundle-host.mjs` does not inline it | `desktop/aiphabee/index.ts:17`, `desktop/scripts/package/bundle-host.mjs:86` |
| A CI-built desktop exists | No. `desktop.yml` uploads no artifact (run `49355012817` on `a458adadb` has none) | `gh api .../actions/runs/49355012817/artifacts` |

Not checked here. The owner confirms these before L1:

1. The staging Worker was deployed from a commit that has the stateless relay (`remote-bridge-retire-v1`
   migration tag in `apps/worker/wrangler.jsonc`), for example with `wrangler deployments list --env staging`.
2. Both staging relay secrets are set: `AIPHABEE_LOCAL_TOKEN_SECRET` and
   `AIPHABEE_REMOTE_BRIDGE_GRANT_SIGNING_KEY` (`wrangler secret list --env staging`).
3. Data isolation. A staging build uses the same Host data (`~/Library/Application Support/AiphaBee/{host,agents}`),
   SDK store (`~/.byok/aiphabee-desktop`), device enrollment and `aiphabee-account` credential namespace as a
   production install, and `desktop/src/host` has no environment override for them. If AiphaBee production is
   installed on the same macOS user, run the check under a separate macOS user. Do not choose "Start fresh" in a
   staging build on a production user: `startFresh` (`desktop/src/host/recovery.ts`) moves those stores aside,
   unpairs the account and clears the device enrollment, and the clear cannot be undone (seen on 2026-12-15,
   stamp `2026-12-15T04-38-50.375Z`).

## Roles

- **Owner:** builds and launches the staging desktop, signs in, approves device pairing, revokes and unpairs,
  approves paid model turns, and toggles the network.
- **Agent:** after the owner signs in to staging Web in the in-app browser, observes `/bots`, reads page state
  and IndexedDB, and records evidence. The agent does not start the Host, a daemon or a real adapter on this Mac:
  that stays under the local credential rule (no Host or daemon outside CI).

Launch, from an AiphaBee checkout at or after `a458adadb`. The Host bundle also needs the shared `@aiphabee/*`
workspaces from the repository root, as `desktop.yml` installs them:

```bash
(cd desktop && bun ci) && npm ci --ignore-scripts --no-audit --no-fund --workspace @aiphabee/local-finance-tools --workspace @aiphabee/local-device-runtime --workspace @aiphabee/stock-research-runtime --workspace @aiphabee/excelrs-wasm && cd desktop && AIPHABEE_ENVIRONMENT=staging bun run dev
```

An older checkout installs `@byok-sdk/*@0.52.0` and fails to bundle.

## Cases

Each case records: what the owner does, what is observed on Web and on Desktop, and the evidence kept.

| # | Owner action | Expected on Web | Expected on Desktop | Evidence |
| --- | --- | --- | --- | --- |
| L1 Pair and connect | Sign in on Desktop with the device code; approve it on staging Web | Device selector lists the Mac online; `board.view` shows the same Bots as Desktop; safety code matches the Desktop fingerprint | Account state `connected` | Screenshots of both sides, device id, safety code |
| L2 Network loss | Cut Desktop's path to the relay for about 2 minutes, then restore it. Turning the Mac's whole network off also cuts the model provider, so a local task is checked only when the cut is limited to the relay | From a second device: offline banner with `cachedAt` (or the no-cache notice when that browser holds no snapshot); input disabled. After reconnect: live again without reload | No error from the remote gate; the relay reconnects by itself; with a relay-only cut, a local task completes | Web banner screenshot, offline-detection time, reconnect time |
| L3 Revoke | Revoke the device on staging `/account/agent` (`DELETE /local/devices/:deviceId`) | Socket closes with `4003`; the `(accountId, deviceId)` IndexedDB bucket is deleted; device leaves the list | Revoked capabilities stop at once; Bots, threads and reports stay on disk; remote calls fail closed | Close code, IndexedDB before/after, Desktop artifact list before/after |
| L4 Unpair from Desktop | Re-pair, then sign out of AiphaBee in Desktop (ADR-0065 D2a) | Device goes offline; no remote call succeeds | `reauth_required` or signed out; `state`/`changed`/`draft` pushes stop; local work stays | Desktop account state, Web state, artifact list |
| L5 One approval, both sides | Re-pair; send one Bot message that produces an approval card (paid turn) | Approve on Web | Card shows decided; a second decide from Desktop is refused or a no-op; one execution only | Card id, both decision results, thread history |
| L6 One scheduler | During L5, close and reopen the Web tab while the turn runs | Reconnects and shows the same turn | One turn id, no re-dispatch from Web | Thread history and turn ids |

**Simulated only:** reconciling a lost save receipt before retry. It cannot be triggered against live services.
It stays covered by the offline W11 suite (`w11-personal-host-coexistence.test.ts`) and the
`putCliArtifactSave` crash case in the [S5 evidence](./2026-12-13-3167-s5-dual-host-evidence.md).

## Cost

- Paid model turns: one for L5 (L6 reuses it). At most two if the first turn produces no approval card.
- Everything else is pairing, relay traffic and page reads on staging.

## Cleanup and Rollback

1. Revoke the test device on staging `/account/agent`.
2. Restore the production data directory backup, if precondition 3 needed one.
3. This file is documentation only: revert its commit to remove it.

## Results

Executed on **2026-12-15 (`04:49Z`–`05:04Z`)** against live staging services. All six cases (**L1–L6**) passed.

### Execution setup

- **Desktop (Personal Host):** `Ancienttwo/aiphabee@6dbeff700` (`@byok-sdk/*@0.54.0`, Bridge 32, schema 19, bundled `desktop/dist/host/host.cjs`) running on Node `v24.22.3` with `AIPHABEE_ENVIRONMENT=staging`, isolated `HOME`, and a throwaway macOS keychain (no production data, login keychain, or `/Applications/AiphaBee.app` touched).
- **Model provider:** local Magpie gateway (`group/deepseek-v4.1-flash`, `pi:magpie-deepseek-v4-1-flash`).
- **Staging Worker + Web:** `https://staging-api.aiphabee.com` and `https://staging.aiphabee.com` (signed-in Chrome window driven via accessibility UI).
- **Test Bot / work thread:** Bot `422b06bf-...` (`亚发`), work thread `d53dce68...` (`W11 Live Relay Acceptance`).
- **Verification notes:**
  - **L2 network cut:** severed outbound TCP/TLS/`fetch` traffic to `staging-api.aiphabee.com` inside the isolated Desktop Host process (leaving the browser and local Magpie gateway reachable, matching the second-device vantage point without dropping workstation Wi-Fi).
  - **L3 IndexedDB check:** verified through Web's live revocation gate (`Access to this computer was revoked` / `"local cache in this browser has been cleared"`, replacing the cached L2 read-only view) rather than direct DevTools/CDP IndexedDB inspection.
  - **Redaction:** device hostname, account identifiers, and full key fingerprint are redacted (`sha256:Rd0DPow_...OEya84`).

### Case outcomes

| # | Status | Observed on Desktop | Observed on Web | Evidence |
| --- | --- | --- | --- | --- |
| L1 Pair and connect | PASS | `connect.accountStart` (`04:49:24Z`) -> approved -> `state: "connected"`, `relayState: "connected"` (`04:50:10Z`), `usage.view` `productMeter.status: "available"` (`0 / 20000` credits). | Listed Mac online (`macOS · Live`), `End-to-end encrypted` (`sha256:Rd0DPow_...OEya84`), mirrored Bot `422b06bf-...` and thread `d53dce68...`. | Paired at `04:50:05.125Z`; fingerprint `sha256:Rd0DPow_...OEya84` |
| L2 Network loss | PASS | Cut relay path at `04:52:12Z`; `relayState` moved to `reconnecting` and `productMeter.status` to `unavailable`, while local turn `f4eb612a...` completed cleanly (`"L2 本地执行正常。"`, zero remote-gate errors). Restored at `04:52:48Z`; relay auto-reconnected at `04:53:27Z` (`productMeter.status: "available"`). | Without reload, transitioned `Live` -> `Reconnecting` -> `Computer offline` with cached read-only view (`Data as of ... (computer offline, read-only)`) and composer + `New thread` disabled. After Desktop reconnected, foreground `scheduleOfflineProbe` auto-recovered to `Live` without reload, re-enabled inputs, and synced `"L2 本地执行正常。"`. | Turn `f4eb612a...` / task `b2a2641c...`; ~75s disconnected window (`04:52:12Z`–`04:53:27Z`); zero reload |
| L3 Revoke | PASS | Immediate live push at `04:57:04Z`: `state: "reauth_required"`, `reasonCode: "local_device_revoked"`, `productMeter.status: "disconnected"`. Local Bot (`botsCount: 1`) and thread history (`itemsCount: 2`, `"L2 本地执行正常。"`) stayed intact on disk. | Revoked on `/account/agent?section=device`; device left paired list. Mounted `/bots` tab (no reload) replaced cached view with `Access to this computer was revoked` (`"...is no longer paired with this account, and its local cache in this browser has been cleared."`). | Desktop `reasonCode: "local_device_revoked"` at `04:57:04Z`; Web revocation gate & cache-cleared state |
| L4 Unpair from Desktop | PASS | Re-paired (`04:58:28Z`, `relayState: "connected"`), then invoked `connect.accountUnpair` (`04:59:29Z`). Transitioned `relayState: "offline"` -> `state: "disconnected"`, `productMeter.status: "disconnected"`, pushes stopped; local Bot and thread (`itemsCount: 2`) preserved. | Mounted `/bots` tab (no reload) dropped `Live` -> `Reconnecting` (inputs disabled) -> `Access to this computer was revoked` (remote calls blocked, browser cache cleared). | `unpaired` at `04:59:36.723Z`; local `botsCount: 1`, `itemsCount: 2` |
| L5 One approval, both sides | PASS | Re-paired (`05:01:14Z`). Sent paid turn `0a4d2e4a...` (`taskId: f0833190...`) running `bash` (`sleep 12 && echo w11-l5-l6-ok`). Pending approval `f6540768-a7d5-4b46-92d6-b921cafc1b8a` appeared at `05:02:52Z`. After Web approved, Desktop showed `status: "approved"` (`busy: true`, `05:03:28Z`); duplicate `activity.approve` was an idempotent no-op (`ok: true, result: null`), and conflicting `activity.reject` failed closed (`method_failed`: `"already has the opposite host approval decision"`). One execution completed with `"w11-l5-l6-ok"`. | Same pending approval card (`outside-file-scope: bash sleep 12 && echo w11-l5-l6-ok`) rendered inline; clicking `Approve` cleared the pending badge and continued `Bot is working…`. | Card `f6540768-a7d5-4b46-92d6-b921cafc1b8a`, task `f0833190...`, turn `0a4d2e4a...` |
| L6 One scheduler | PASS | Single work-thread turn `0a4d2e4a...` (`taskId: f0833190...`) ran continuously to completion (`"w11-l5-l6-ok"` at `05:03:53Z`), followed only by the expected work-thread-to-main-thread report (`9ec792aa...`); zero re-dispatch from Web. | Closed `/bots` tab while `0a4d2e4a...` was in-flight (`busy: true`) and reopened via `Reopen Closed Tab`; re-handshook E2EE to `Live` and displayed `"w11-l5-l6-ok"` on the same thread. | Thread dump `e4`/`e5`, single work-thread turn `0a4d2e4a...` |

### Cleanup verification

- `05:04:20Z`–`05:04:34Z`: Unpaired the test device from Desktop (`state: "disconnected"`, confirmed revoked on Web), exited the isolated Host cleanly (`code: 0`), and removed the temporary AiphaBee worktree, isolated `HOME`, and throwaway keychain.

## Manual run on the packaged build

Executed by the owner on **2026-12-15 (`08:50Z`–`10:25Z`)** against the same staging services. It used a packaged Desktop from `Ancienttwo/aiphabee@30326b910` with the local data profile of aimpact-inc/byok-sdk#3262 (`BYOK_PROFILE=w11`), so production data stayed untouched. Web was checked from Chrome on the Mac and from a phone on cellular data. The Mac's Wi-Fi was turned off for the network cut.

| # | Status | Observed | Gap |
| --- | --- | --- | --- |
| L1 Pair and connect | PASS with gap | Paired; Web listed the Mac Live, E2E, with the same five Bots and a readable thread. Desktop checked the approved key fingerprint at pairing (`desktop/aiphabee/account.ts`). | Desktop shows no safety code anywhere, so a person cannot compare it with Web's; Web's base64url code mixes `O` and `0` (Ancienttwo/aiphabee#2664). |
| L2 Network loss | PASS with gap | The phone left Live at once with input disabled, later showed the offline state, and returned to Live without reload when Wi-Fi came back. | With an abrupt drop, the phone stayed in `reconnecting` for several minutes before `offline`: the relay keeps the dead device socket until the runtime reaps it (Ancienttwo/aiphabee#2665). The phone held no cache snapshot, so no `cachedAt` line appeared. |
| L3 Revoke | PASS | Device `revoked`; the browser's `(accountId, deviceId)` IndexedDB bucket went from 1 to 0; the mounted `/bots` tab showed the revocation gate without reload; Desktop asked to sign in again; Host kept 5 Bots, 3 turns, 1 report, 3 widgets. | The `4003` close code was not captured; the outcome is shown by both sides' states. |
| L4 Unpair from Desktop | PASS | Re-pairing reused the same device id and set it back to `active`; Desktop sign-out set it to `revoked` and removed it from the paired list; Host data unchanged. | A tab left on the revocation gate does not recover after re-pairing until reloaded. |
| L5 One approval, both sides | PASS (choice card) | The Bot asked a single-choice question; the owner answered `執行` on Web; Host recorded one `answer` turn. | `sleep`/`echo` was auto-allowed, so no Host permission card appeared; the permission-card path is covered by the scripted run above. |
| L6 One scheduler | PASS | One `thread_open` turn ran the command once (`w11-l5-ok`, exit 0, 11.9 s), followed by one `thread_report`; no re-dispatch from Web. | Tab close and reopen during the turn was not repeated; covered by the scripted run above. |

The scripted run cut only the Host process's traffic to the relay, so its socket closed cleanly and offline detection was immediate; the abrupt Wi-Fi drop in this run is what exposed Ancienttwo/aiphabee#2665.
