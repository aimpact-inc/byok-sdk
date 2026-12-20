#!/usr/bin/env bash
# Run the npm driver in an isolated workspace, outside the SDK dependency graph.
set -euo pipefail
umask 077
here=$(cd "$(dirname "$0")" && pwd -P)
if [[ $# == 0 ]]; then echo "Supply one or more absolute OpenCode executable paths" >&2; exit 2; fi
for bin in "$@"; do [[ "$bin" == /* && -x "$bin" ]] || exit 2; done
root=$(mktemp -d /tmp/byok-oc-policy.XXXXXXXX)
trap 'rm -rf -- "$root"' EXIT
printf '%s\n' '{"private":true,"type":"module"}' > "$root/package.json"
cp "$here"/{probe.mjs,opencode-permission.mjs,opencode-qualification-entry.mjs} "$here"/../{loopback,opencode-fixture}.ts "$root/"
npm install --prefix "$root" --registry=https://registry.npmjs.org --ignore-scripts --no-audit --no-fund --omit=optional @botiverse/oar@0.155.4 @agentclientprotocol/sdk@1.4.0
for bin in "$@"; do
  sandbox=$(mktemp -d "$root/run.XXXXXXXX")
  mkdir "$sandbox/home" "$sandbox/tmp"
  env -i HOME="$sandbox/home" TMPDIR="$sandbox/tmp" LANG=en_US.UTF-8 PATH="$(dirname "$(command -v node)"):/usr/bin:/bin:/usr/sbin:/sbin" \
    node "$root/probe.mjs" "$bin"
done
