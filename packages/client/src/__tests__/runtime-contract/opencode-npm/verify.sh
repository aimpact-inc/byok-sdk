#!/usr/bin/env bash
# Run the npm driver in an isolated workspace, outside the SDK dependency graph.
set -euo pipefail
umask 077
here=$(cd "$(dirname "$0")" && pwd -P)
if [[ $# == 0 ]]; then echo "Supply one or more absolute OpenCode executable paths or --queue-only" >&2; exit 2; fi
if [[ $# == 1 && "$1" == --queue-only ]]; then shift; fi
for bin in "$@"; do [[ "$bin" == /* && -x "$bin" ]] || exit 2; done
root=$(mktemp -d /tmp/byok-oc-policy.XXXXXXXX)
trap 'rm -rf -- "$root"' EXIT
printf '%s\n' '{"private":true,"type":"module"}' > "$root/package.json"
suite="$root/src/__tests__/runtime-contract/opencode-npm"
mkdir -p "$suite" "$root/src/util" "$root/src/adapters/opencode"
cp "$here"/{probe,queue,opencode-permission,opencode-qualification-entry}.mjs "$here"/../{loopback,opencode-fixture}.ts "$here/../../fixtures/fake-acp-agent.mjs" "$suite/"
cp "$here/../../../util/existing-ancestor.ts" "$root/src/util/"
cp "$here/../../../adapters/opencode/npm-session.mjs" "$root/src/adapters/opencode/"
npm install --prefix "$root" --registry=https://registry.npmjs.org --ignore-scripts --no-audit --no-fund --omit=optional @botiverse/oar@0.155.4 @agentclientprotocol/sdk@1.4.0
run_probe() {
  sandbox=$(mktemp -d "$root/run.XXXXXXXX")
  mkdir "$sandbox/home" "$sandbox/tmp"
  env -i HOME="$sandbox/home" TMPDIR="$sandbox/tmp" LANG=en_US.UTF-8 PATH="$(dirname "$(command -v node)"):/usr/bin:/bin:/usr/sbin:/sbin" \
    node "$@"
}
run_probe "$suite/queue.mjs"
for bin in "$@"; do run_probe "$suite/probe.mjs" "$bin"; done
