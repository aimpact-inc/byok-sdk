# Next release files

Host upgrade steps and upgrade-manifest entries of the next release, one file
per change, so two PRs never edit the same lines:

- `docs/releases/next/<name>.md`: Host steps, one or more `## ` sections. Their
  headings stay unique across this directory, because the release puts them in
  one checklist.
- `docs/releases/next/<name>.json`: an array of
  [upgrade-manifest entries](../../upgrade-manifest.md). An entry's `migration`
  may point at a section here, as `docs/releases/next/<name>.md#<anchor>`.

`<name>` is the issue number of the change, or a lowercase slug. CHANGELOG
entries go in [docs/changelog.d](../../changelog.d/README.md).

`packages/cli/upgrade-manifest.json` keeps what the last release wrote until
the release preparation. After the version bump it runs
`node scripts/release/check-upgrade-manifest.mjs --assemble <x.y.z> --date <YYYY-MM-DD>`:
the steps become `docs/releases/host-upgrade-<x.y.z>.md`, the entries move into the
shipped manifest, every link here is pointed at the checklist, and these
files are deleted. This file stays.
