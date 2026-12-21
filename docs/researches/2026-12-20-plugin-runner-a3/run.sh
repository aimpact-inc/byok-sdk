#!/usr/bin/env bash
# A3 Linux evidence run (#3413): builds both runner routes from source and runs the acceptance harness.
#
#   bash docs/researches/2026-12-20-plugin-runner-a3/run.sh [OUT]
#
# Needs Linux x86_64, Node 24 on PATH, cargo, cc, bubblewrap and xz, network to crates.io,
# registry.npmjs.org and nodejs.org for the builds, and one of two ways to set process budgets:
#   - root with cgroup v1 (this research VM): the harness drops every sandboxed runner to uid 65534, the
#     stand-in for an unprivileged desktop user, so OUT must be traversable by that uid;
#   - a desktop user in a delegated cgroup v2 scope (platform/linux-desktop/collect-evidence.sh starts
#     one with systemd-run); not exercised on this VM, exercised on a GitHub-hosted Ubuntu 24.04 runner.
# OUT defaults to a fresh directory under /var/tmp. Optional environment:
#   A3_CYCLES=100            start-call-destroy cycles per runner and backend
#   A3_NODE26_TARBALL=<file> a local node-v26.15.1-linux-x64.tar.xz instead of downloading it
#   A3_HOST_CHAIN=0          skip the Host-chain SEA, which needs the workspace installed and built
#   A3_COMPAT=1              also run the client MCP regression tests (case 6; needs `bun install` done)
#   BYOK_TEST_NSH_BIN=<nsh>  also run the DCF fixture under the pinned NSH hardened QuickJS
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
out="${1:-$(mktemp -d /var/tmp/byok-a3.XXXXXX)}"
mkdir -p "$out/bin" "$out/cache"
chmod 755 "$out" "$out/bin"
cycles="${A3_CYCLES:-100}"
host_chain="${A3_HOST_CHAIN:-1}"

[ "$(uname -s)-$(uname -m)" = "Linux-x86_64" ] || { echo "A3 harness needs Linux x86_64" >&2; exit 1; }
if [ "$(id -u)" != 0 ]; then
  scope="/sys/fs/cgroup$(sed -n 's/^0:://p' /proc/self/cgroup)"
  for controller in memory pids cpu; do
    grep -qw "$controller" "$scope/cgroup.controllers" 2>/dev/null \
      || { echo "A3 harness needs root, or a delegated cgroup v2 scope (systemd-run --user --scope -p Delegate=yes)" >&2; exit 1; }
  done
fi
node --version | grep -q '^v24\.' || { echo "Node 24 must be first on PATH" >&2; exit 1; }
command -v bwrap >/dev/null || echo "note: bubblewrap missing (apt-get install -y bubblewrap); only the Landlock backend will run" >&2

# Official Node 26 for the Host's own SEA chain (bundle-host.mjs needs >= 25.5 for --build-sea).
node26_version=v26.15.1
node26_sha256=382e7f8a496c242fcfa2063d23d7904cb5b0629a6cb059e26548f047511e41ae
if [ "$host_chain" = 1 ]; then
  tarball="${A3_NODE26_TARBALL:-$out/cache/node-$node26_version-linux-x64.tar.xz}"
  [ -f "$tarball" ] || curl -fsSL -o "$tarball" "https://nodejs.org/dist/$node26_version/node-$node26_version-linux-x64.tar.xz"
  echo "$node26_sha256  $tarball" | sha256sum -c --quiet
  tar -xJf "$tarball" -C "$out/cache"
  node26="$out/cache/node-$node26_version-linux-x64/bin/node"
fi

echo "== build: Route B engine (rquickjs / QuickJS-ng)"
CARGO_TARGET_DIR="$out/cargo-target" cargo build --quiet --release --locked --manifest-path "$here/engine-qjs/Cargo.toml"
install -m 755 "$out/cargo-target/release/byok-js-engine" "$out/bin/byok-js-engine"

echo "== build: Route A Runner SEA (Node 24 + postject) and the Host's SEA chain (Node 26)"
node "$here/harness/build-sea.mjs" --out "$out"
if [ "$host_chain" = 1 ]; then
  (cd "$repo/examples/desktop-bot-app" && SEA_NODE="$node26" node "$here/harness/build-sea.mjs" --out "$out" --host-chain)
fi

echo "== build: Landlock + seccomp launcher, and the case 7 seccomp wrapper"
cc -O2 -Wall -Wextra -Werror -o "$out/bin/landlock-exec" "$here/sandbox/landlock-exec.c"
cc -O2 -Wall -Wextra -Werror -o "$out/bin/seccomp-exec" "$here/sandbox/seccomp-exec.c"
chmod 755 "$out/bin"/*

runners=(--runner "a-node24=$out/bin/byok-runner-node24")
[ "$host_chain" != 1 ] || runners+=(--runner "a-node26-host-chain=$out/bin/byok-runner-node26-host-chain")
runners+=(--runner "b-qjs=$out/bin/byok-js-engine")
harness=(node "$here/harness/run.mjs" --landlock-exec "$out/bin/landlock-exec" "${runners[@]}")

echo "== sizes"
for file in "$out/bin"/byok-*; do
  printf '%s %s %s %s\n' "$(basename "$file")" "$(stat -c %s "$file")" "$(xz -9 -T1 -c "$file" | wc -c)" "$(sha256sum "$file" | cut -d' ' -f1)"
done | tee "$out/sizes.txt"

echo "== cases 2, 3, 4 and the benchmark"
"${harness[@]}" --out "$out" --only 2,3,4,8 --cycles "$cycles"

# Case 1's network namespace needs root here. A desktop user runs case 1 on the network it has (the results
# record the interfaces seen).
if [ "$(id -u)" = 0 ]; then
  echo "== case 1 inside a network namespace with loopback only (no route off the machine)"
  bwrap --dev-bind / / --unshare-net -- "${harness[@]}" --out "$out" --only 1
else
  echo "== case 1 on the network this machine has"
  "${harness[@]}" --out "$out" --only 1
fi

# The wrapper confines the harness itself and needs no user namespace, so a desktop user can run it too.
echo "== case 7 with user namespaces and Landlock taken away by a seccomp filter"
mkdir -p "$out/policy"
node --input-type=module -e "
  import { writeFileSync } from 'node:fs';
  import { noSandboxKernelProgram } from '$here/harness/seccomp.mjs';
  writeFileSync('$out/policy/no-sandbox-kernel.bpf', noSandboxKernelProgram().bytes);"
"$out/bin/seccomp-exec" "$out/policy/no-sandbox-kernel.bpf" "${harness[@]}" --out "$out" --only 7

if [ -n "${BYOK_TEST_NSH_BIN:-}" ]; then
  echo "== DCF fixture under NSH hardened QuickJS"
  rm -rf "$out/nsh-compat" && cp -r "$here/nsh-compat" "$out/nsh-compat"
  cp "$here/fixtures/plugin/tools/server.mjs" "$out/nsh-compat/server.mjs"
  (cd "$out/nsh-compat" && "$BYOK_TEST_NSH_BIN" test) 2>&1 | tee "$out/nsh-compat.txt"
fi

if [ "${A3_COMPAT:-0}" = 1 ]; then
  echo "== case 6: client MCP regression tests"
  (cd "$repo/packages/client" && npx vitest run src/__tests__/mcp-toolset-connections.test.ts \
    src/__tests__/mcp-loopback-gateway.test.ts src/__tests__/mcp-server-core.test.ts) 2>&1 | tee "$out/compat.txt"
fi

node "$here/harness/summarize.mjs" "$out" > "$out/tables.md"
echo "== done: $out (tables in $out/tables.md)"
