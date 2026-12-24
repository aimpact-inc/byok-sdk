# Release process notes

Per-release records live beside this file (`vX.Y.Z.md`, `vX.Y.Z-publication.md`).
This page holds the standing steps that every release repeats.

## Publishing

The current route uses the owner's local npm session with npm web
authentication (`npm_config_auth_type=web`, approved in the browser) on
release day. Use the accepted CI artifacts, print the plan, then obtain the owner's
publication authorization. Follow the
[release responsibility runbook](../../deploy/runbooks/release-responsibility.md#release-checklist).

## Next release files

Every PR writes its release notes in files of its own, so merging one PR
never makes another conflict:

- CHANGELOG entries: `docs/changelog.d/<issue or slug>.<category>.md`
  ([form](../changelog.d/README.md)). `CHANGELOG.md` has no `Unreleased`
  section.
- Host upgrade steps: `docs/releases/next/<issue or slug>.md`, and
  upgrade-manifest entries: `docs/releases/next/<issue or slug>.json`
  ([form](next/README.md)).

The release preparation bumps the versions, then runs
`node scripts/release/check-upgrade-manifest.mjs --assemble <x.y.z> --date <YYYY-MM-DD>`,
which writes the CHANGELOG section, `host-upgrade-<x.y.z>.md` and the shipped
manifest from these files and deletes them
([upgrade manifest](../upgrade-manifest.md#release-steps)).

## Upgrade manifest

The [0.57.1 release](v0.57.1.md) carries the 0.57.0 → 0.57.1 manifest
with zero breaking and zero additive entries. It has no Host upgrade steps. The
[archived manifest](../../packages/client/upgrade-history/0.57.0-0.57.1.json)
matches the manifest at the `v0.57.1` tag. The baseline is now 0.57.1. Put
subsequent changes in the [next release files](#next-release-files).

The [0.57.0 release](v0.57.0.md) carries the 0.56.0 → 0.57.0 manifest
with nine breaking entries and seven additive entries. Read the
[Host upgrade checklist](host-upgrade-0.57.0.md) before updating logical model
profiles (`helium`), `@byok-sdk/bot-collaboration/testing/host` imports,
pre-0.43.0 daemon journals, legacy Agent-home lease markers, or desktop
`HostStore` Schema 20 / Bridge 35, or packaging the Host SEA (Node >= 25.5).
The cut manifest is archived at
`packages/client/upgrade-history/0.56.0-0.57.0.json`.

The [0.56.0 release](v0.56.0.md) carries the 0.55.0 → 0.56.0 manifest
with two breaking entries and one additive entry. Read the
[Host upgrade checklist](host-upgrade-0.56.0.md) before upgrading desktop
Bridge 34 / NSH `v0.10.0` or applying hosted Postgres migration
`0044_saas_host_store.sql`. The cut manifest is archived at
`packages/client/upgrade-history/0.55.0-0.56.0.json`.

The [0.55.0 release](v0.55.0.md) carries the 0.54.0 → 0.55.0 manifest
with three breaking entries and five additive entries. Read the
[Host upgrade checklist](host-upgrade-0.55.0.md) before upgrading desktop
Bridge 33, removing `permissions.json` v2 files, or updating `platformSecretStore`
fork call sites. The cut manifest is archived at
`packages/client/upgrade-history/0.54.0-0.55.0.json`.

The [0.54.0 release](v0.54.0.md) carries the 0.53.0 → 0.54.0 manifest
with five breaking entries and seven additive entries. Read the
[Host upgrade checklist](host-upgrade-0.54.0.md) before changing desktop
stores, Bridge 32, or report layouts. The cut manifest is archived at
`packages/client/upgrade-history/0.53.0-0.54.0.json`.

The [0.53.0 release](v0.53.0.md) carries the 0.52.0 → 0.53.0 manifest
with 26 breaking entries and eight additive entries. Read the
[Host upgrade checklist](host-upgrade-0.53.0.md) before changing stores.
The cut manifest is archived at
`packages/client/upgrade-history/0.52.0-0.53.0.json`.

The [0.52.0 release](v0.52.0.md) carries the 0.51.0 → 0.52.0 manifest
with three breaking entries and one additive entry. Follow the
[Host upgrade checklist](host-upgrade-0.52.0.md). The cut manifest is archived
at `packages/client/upgrade-history/0.51.0-0.52.0.json`.

The [0.51.0 release](v0.51.0.md) carries the 0.50.0 → 0.51.0 manifest
with nine breaking and seven additive entries. Follow the
[Host upgrade checklist](host-upgrade-0.51.0.md). The cut manifest is archived
at `packages/client/upgrade-history/0.50.0-0.51.0.json`.

The [0.50.0 release](v0.50.0.md) carries the 0.49.0 → 0.50.0 manifest
with 26 breaking and 12 additive entries. Follow the
[Host upgrade checklist](host-upgrade-0.50.0.md). The cut manifest is archived
at `packages/client/upgrade-history/0.49.0-0.50.0.json`.

The [0.49.0 release](v0.49.0.md) carries the 0.48.0 → 0.49.0 manifest
with 19 breaking and 26 additive entries. Follow the
[Host upgrade checklist](host-upgrade-0.49.0.md). The cut manifest is archived
at `packages/client/upgrade-history/0.48.0-0.49.0.json` and the baseline reflects
the published snapshot.

The [0.48.0 release](v0.48.0.md) carries the 0.47.1 → 0.48.0 manifest
with three breaking and seven additive entries. Follow the
[Host upgrade checklist](host-upgrade-0.48.0.md). The cut manifest is archived
at `packages/client/upgrade-history/0.47.1-0.48.0.json` and the baseline reflects
the published snapshot.

The [0.47.1 release](v0.47.1.md) carried the 0.47.0 → 0.47.1 manifest
with zero breaking and zero additive entries. The cut manifest is archived
at `packages/client/upgrade-history/0.47.0-0.47.1.json`.

The [0.47.0 release](v0.47.0.md) carries the 0.46.1 → 0.47.0 manifest
with zero breaking and five additive entries. Follow its
[Host upgrade checklist](host-upgrade-0.47.0.md). The cut manifest is archived
at `packages/client/upgrade-history/0.46.1-0.47.0.json`.

The [0.46.1 release](v0.46.1.md) carried the 0.46.0 → 0.46.1 manifest
with zero breaking and zero additive entries. The cut manifest is archived
at `packages/client/upgrade-history/0.46.0-0.46.1.json`.

The [0.46.0 release](v0.46.0.md) carries the 0.45.1 → 0.46.0 manifest
with two breaking entries, `pi-160-closure` and `dsh-session-log-upload-off`.
Follow its
[Host upgrade checklist](host-upgrade-0.46.0.md). The cut manifest is archived
at `packages/client/upgrade-history/0.45.1-0.46.0.json`.

The [0.45.1 release](v0.45.1.md) carried the 0.45.0 → 0.45.1 manifest
with zero breaking and zero additive entries. The cut manifest is archived
at `packages/client/upgrade-history/0.45.0-0.45.1.json`.

The [0.45.0 release](v0.45.0.md) carried the 0.44.1 → 0.45.0 manifest
with 12 breaking and 14 additive entries. Follow its
[Host upgrade checklist](host-upgrade-0.45.0.md) when migrating from wire v7.
The cut manifest is archived at
`packages/client/upgrade-history/0.44.1-0.45.0.json`.

The 0.44.0 → 0.44.1 manifest is archived at
`packages/client/upgrade-history/0.44.0-0.44.1.json`. Keep using the
[0.44.0 Host upgrade checklist](host-upgrade-0.44.0.md) when migrating from
wire v6. The 0.43.0 → 0.44.0 manifest is archived at
`packages/client/upgrade-history/0.43.0-0.44.0.json`.
The published 0.42.0 → 0.43.0 manifest remains in
`packages/client/upgrade-history/0.42.0-0.43.0.json`.

A release ships `packages/client/upgrade-manifest.json` with one entry per Host-visible change since the previous release; breaking entries need a MINOR, never a PATCH (Q8). See [the upgrade manifest](../upgrade-manifest.md#release-steps).

## Protocol compatibility baseline

`packages/protocol/src/__tests__/compat.test.ts` decides wire compatibility
from evidence, not the author's judgment (see "Freeze rule" in
`docs/protocol.md`). The wire is at major 9
([Wire v9](host-upgrade-0.49.0.md#wire-v9-2780)). 0.48.0 is the last v8 release,
and 0.49.0 is the first v9 release.

Retired v2 evidence. `golden/v2.envelopes.ndjson`, `golden/v2.http.ndjson`
and the v2 registry `golden/releases.json` (floor 0.25.0; 0.25.0, 0.26.0 and
0.26.1, envelopes only) are read-only and pinned by whole-file hash. They are
a negative oracle: the current decoder rejects every v2 envelope. Do not edit,
append to, or register anything in them.

Retired v3 evidence. `golden/v3.envelopes.ndjson`, `golden/v3.http.ndjson` and
`golden/v3.releases.json` (0.27.0 through 0.30.2) are read-only and pinned by
whole-file hash. The current decoder rejects every v3 envelope.

Retired v4 evidence. `golden/v4.envelopes.ndjson`, `golden/v4.http.ndjson` and
`golden/v4.releases.json` (0.31.0 through 0.33.0) are read-only and pinned by
whole-file hash. The current decoder rejects every v4 envelope.

Retired v5 evidence. `golden/v5.envelopes.ndjson`, `golden/v5.http.ndjson` and
`golden/v5.releases.json` (0.34.0 through 0.40.0) are read-only and pinned by
whole-file hash. The current decoder rejects every v5 envelope.

Retired v6 evidence. `golden/v6.envelopes.ndjson`, `golden/v6.http.ndjson`
and `golden/v6.releases.json` (0.41.0 through 0.43.0) are byte-identical to
the v0.43.0 tag, read-only and pinned by whole-file hash. The current decoder
rejects every v6 envelope. Lines appended to the v6 corpora after 0.43.0 were
never released; their cases are in the v7 corpus.

Retired v7 evidence. `golden/v7.envelopes.ndjson`, `golden/v7.http.ndjson`
and `golden/v7.releases.json` are read-only and pinned by whole-file hash.
The 0.44.0 and 0.44.1 registrations cover the same 507 envelope and 40 HTTP
lines. The current decoder rejects v7 envelopes.

Retired v8 evidence. `golden/v8.envelopes.ndjson`, `golden/v8.http.ndjson`
and `golden/v8.releases.json` are read-only and pinned by whole-file hash.
The 0.48.0 release pins 523 envelope and 43 HTTP lines. The current decoder
rejects v8 envelopes.

v9 evidence. The initial `golden/v9.envelopes.ndjson` and
`golden/v9.http.ndjson` derive from the frozen v8 corpus through
`packages/protocol/src/__tests__/generate-v9-corpus.mjs`. `golden/v9.releases.json`
registers 0.49.0 (538 envelope and 44 HTTP lines), 0.50.0 (559 and 45),
0.51.0, 0.52.0, 0.53.0, 0.54.0, 0.55.0, 0.56.0, 0.57.0 and 0.57.1 (562 and 46 each). Each registration pins line counts and
SHA-256 prefixes for both corpora. Covered prefixes are immutable, and
further lines are append-only.

Rejection oracle. The `devDependencies` alias `byok-protocol-previous` in
`packages/protocol/package.json` pins the 0.48.0 registry tarball. The suite
proves that its decoder rejects v9 envelopes and reads the frozen
cross-version refusal. Use registry tarball URLs for published decoders.
Bun can link an `npm:` alias to the current workspace when the versions match.

### Every stable release

1. Before tagging, run `bun run --filter @byok-sdk/protocol test`. When the
   package version is neither registered in v9 nor a v8 release, the test
   fails and prints the exact entry to append to `golden/v9.releases.json`,
   with both `envelopes` and `http` prefixes. Append it unchanged only as
   part of the stable release preparation whose published bytes it will
   record. The diagnostic is print-only.
2. Do not edit an earlier entry or any line it covers. A mistake in a released
   line is corrected by a new line.

Feature PRs leave the package manifest at the current train. An intentional
public API change is recorded in a `docs/changelog.d` fragment. A breaking entry
requires a MINOR. Release preparation owns the version bump and corpus
registration.

### Published v9 decoder baseline

Once the first v9 package is published, pin its registry tarball and
integrity as the same-major decoder baseline. Use it to check that current
schemas accept the released shapes and that each new gated row uses a flag
unknown to that baseline.
