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
| L2 Network loss | Turn the Mac's network off for about 2 minutes while a local task runs, then back on | From a second device: offline banner with the cached read-only view and its `cachedAt`; input disabled. After reconnect: live again without reload | Local task and local tools keep working; no error from the remote gate | Desktop task timeline, Web banner screenshot, reconnect time |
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

Not run yet.
