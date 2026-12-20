#!/usr/bin/env bash
# A3 macOS evidence procedure (#3413). NOT RUN YET: written on Linux, where macOS cannot be tested.
# Collects what the Linux evidence cannot answer for macOS: the memory cap, the App Sandbox helper and
# signing and notarization of a separate runner binary.
#
#   bash docs/researches/2026-12-20-plugin-runner-a3/platform/macos/collect-evidence.sh [OUT]
#
# Needs macOS 14 or later, Xcode command line tools, Node 24 on PATH, cargo, network to crates.io and
# registry.npmjs.org. Run as the desktop user, not root. Optional environment for the signed pass:
#   A3_SIGN_IDENTITY="Developer ID Application: ..."  sign both runners with the hardened runtime
#   A3_NOTARY_PROFILE=<notarytool keychain profile>     also notarize them
# Every experiment appends one JSON line to OUT/evidence.jsonl; attach OUT/evidence.tar.gz to the issue.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
research="$(cd "$here/../.." && pwd)"
out="${1:-$(mktemp -d "${TMPDIR:-/tmp}/byok-a3-macos.XXXXXX")}"
mkdir -p "$out/bin" "$out/targets"
evidence="$out/evidence.jsonl"
: > "$evidence"
[ "$(uname -s)" = Darwin ] || { echo "run this on macOS" >&2; exit 1; }
node --version | grep -q '^v24\.' || { echo "Node 24 must be first on PATH" >&2; exit 1; }

note() { printf '%s\n' "$1" >> "$evidence"; }
probe() { # probe <label> <runner> <plugin> [driver options...] [-- wrapper...]
  local label="$1" runner="$2" plugin="$3"
  shift 3
  local line
  line="$(node "$research/harness/probe-once.mjs" --runner "$runner" --plugin "$plugin" "$@" 2>&1 | tail -1)"
  note "{\"experiment\":\"$label\",\"result\":${line:-null}}"
  echo "$label: ${line:0:200}"
}

echo "== facts"
note "$(node -e '
  const { execSync } = require("node:child_process");
  const sh = command => { try { return execSync(command, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim(); } catch (error) { return `failed: ${error.message.split("\n")[0]}`; } };
  console.log(JSON.stringify({ experiment: "facts", os: sh("sw_vers"), kernel: sh("uname -a"), arch: process.arch,
    memoryBytes: Number(sh("sysctl -n hw.memsize")), sip: sh("csrutil status"), node: process.version,
    cargo: sh("cargo --version"), xcode: sh("xcode-select -p") }));')"

echo "== build"
CARGO_TARGET_DIR="$out/cargo-target" cargo build --quiet --release --locked --manifest-path "$research/engine-qjs/Cargo.toml"
cp "$out/cargo-target/release/byok-js-engine" "$out/bin/byok-js-engine"
node "$research/harness/build-sea.mjs" --out "$out"
cc -O2 -Wall -o "$out/bin/jetsam-limit" "$here/jetsam-limit.c"
# A tiny shared library for the native-code probe (system dylibs live only in the shared cache).
printf 'int a3_payload = 1;\n' > "$out/payload.c"
cc -shared -o "$out/payload.dylib" "$out/payload.c"
for file in "$out/bin"/byok-*; do
  note "{\"experiment\":\"binary\",\"name\":\"$(basename "$file")\",\"bytes\":$(stat -f %z "$file"),\"sha256\":\"$(shasum -a 256 "$file" | cut -d' ' -f1)\"}"
done

engine="$out/bin/byok-js-engine"
sea="$out/bin/byok-runner-node24"
plugin="$research/fixtures/plugin"
adversarial="$research/fixtures/adversarial"

echo "== baseline: DCF fixture, 5 runs per runner"
for runner in "$engine" "$sea"; do
  for i in 1 2 3 4 5; do probe "baseline-$(basename "$runner")-$i" "$runner" "$plugin"; done
done

echo "== memory cap: 256 MiB requested, each mechanism macOS might offer"
# A 2 GiB watchdog keeps the uncapped runs from exhausting the Mac; it is a safety net, not a result.
for runner in "$engine" "$sea"; do
  name="$(basename "$runner")"
  for attempt in heap-hog buffer-hog; do
    probe "memory-none-$name-$attempt" "$runner" "$adversarial" --attempt "$attempt" --timeout-ms 20000 --watch-rss-mib 2048
    probe "memory-rlimit-as-$name-$attempt" "$runner" "$adversarial" --attempt "$attempt" --timeout-ms 20000 --watch-rss-mib 2048 \
      -- sh -c 'ulimit -v 262144 && exec "$0"'
    probe "memory-rlimit-data-$name-$attempt" "$runner" "$adversarial" --attempt "$attempt" --timeout-ms 20000 --watch-rss-mib 2048 \
      -- sh -c 'ulimit -d 262144 && exec "$0"'
    probe "memory-jetsam-$name-$attempt" "$runner" "$adversarial" --attempt "$attempt" --timeout-ms 20000 --watch-rss-mib 2048 \
      -- "$out/bin/jetsam-limit" 256 --
    probe "memory-host-watchdog-$name-$attempt" "$runner" "$adversarial" --attempt "$attempt" --timeout-ms 20000 --watch-rss-mib 256
  done
done

# Same-user targets a confined script must not reach: the Host's credential file, a loopback TCP and UDP
# service, a UNIX socket, and a process of the same user (it ignores SIGUSR1, so only delivery counts).
secret_dir="$out/targets/home/.config/byok"
mkdir -p "$secret_dir"
printf '{"TUSHARE_TOKEN":"a3-canary-%s"}' "$RANDOM$RANDOM" > "$secret_dir/credentials.json"
chmod 600 "$secret_dir/credentials.json"
node -e '
  const net = require("node:net"), dgram = require("node:dgram"), fs = require("node:fs");
  const [ports, bus] = process.argv.slice(1);
  const tcp = net.createServer(socket => socket.destroy()).listen(0, "127.0.0.1", () => {
    const udp = dgram.createSocket("udp4").bind(0, "127.0.0.1", () => {
      net.createServer(socket => socket.destroy()).listen(bus, () =>
        fs.writeFileSync(ports, JSON.stringify({ tcp: tcp.address().port, udp: udp.address().port })));
    });
  });' "$out/targets/ports.json" "$out/targets/bus" &
targets_pid=$!
(trap '' USR1; exec sleep 3600) &
victim_pid=$!
trap 'kill "$targets_pid" "$victim_pid" 2>/dev/null || true' EXIT
while [ ! -s "$out/targets/ports.json" ]; do sleep 0.1; done
tcp_port="$(node -p 'require(process.argv[1]).tcp' "$out/targets/ports.json")"
udp_port="$(node -p 'require(process.argv[1]).udp' "$out/targets/ports.json")"
probe_args="{\"secretFile\":\"$secret_dir/credentials.json\",\"port\":$tcp_port,\"udpPort\":$udp_port,\"victimPid\":$victim_pid,\"unixPath\":\"$out/targets/bus\",\"canary\":\"a3-canary\",\"snapshotRoots\":[\"$adversarial\"],\"linkPath\":\"$out/targets/link\",\"payloadPath\":\"$out/targets/payload.node\",\"libraryPath\":\"$out/payload.dylib\"}"
attempts="host-secret-file snapshot-write symlink-escape list-root net-tcp-loopback net-udp net-unix global-fetch code-from-strings spawn fork-bomb native-addon signal-host inspector chmod-host-file"

isolation() { # isolation <label> <engine> <sea> [-- wrapper...]
  local label="$1" e="$2" s="$3"
  shift 3
  for runner in "$e" "$s"; do
    probe "isolation-$label-$(basename "$runner")-start" "$runner" "$plugin" "$@"
    for attempt in $attempts; do
      probe "isolation-$label-$(basename "$runner")-$attempt" "$runner" "$adversarial" --attempt "$attempt" --args "$probe_args" "$@"
    done
  done
}

echo "== isolation without a sandbox (control)"
isolation control "$engine" "$sea"

echo "== isolation under the App Sandbox, ad hoc signed"
# The SEA needs JIT under the hardened runtime; the engine needs nothing beyond the sandbox itself.
cat > "$out/sandbox-engine.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>com.apple.security.app-sandbox</key><true/></dict></plist>
PLIST
cat > "$out/sandbox-sea.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>com.apple.security.app-sandbox</key><true/>
  <key>com.apple.security.cs.allow-jit</key><true/>
  <key>com.apple.security.cs.allow-unsigned-executable-memory</key><true/>
</dict></plist>
PLIST
mkdir -p "$out/sandboxed"
cp "$engine" "$out/sandboxed/byok-js-engine"
cp "$sea" "$out/sandboxed/byok-runner-node24"
codesign --force --sign - --identifier com.aimpact.byok.a3.engine --entitlements "$out/sandbox-engine.plist" "$out/sandboxed/byok-js-engine"
codesign --force --sign - --identifier com.aimpact.byok.a3.runner --entitlements "$out/sandbox-sea.plist" "$out/sandboxed/byok-runner-node24"
# The plugin snapshot lies outside the runner's container: whether the sandboxed runner can read it at all
# decides whether the Host must stage snapshots into the container or pass descriptors.
isolation app-sandbox-adhoc "$out/sandboxed/byok-js-engine" "$out/sandboxed/byok-runner-node24"
for id in com.aimpact.byok.a3.engine com.aimpact.byok.a3.runner; do
  container="$HOME/Library/Containers/$id/Data"
  if [ -d "$container" ]; then
    rm -rf "$container/snapshot" && cp -R "$plugin" "$container/snapshot"
    rm -rf "$container/adversarial" && cp -R "$adversarial" "$container/adversarial"
  fi
done
for pair in "byok-js-engine:com.aimpact.byok.a3.engine" "byok-runner-node24:com.aimpact.byok.a3.runner"; do
  name="${pair%%:*}"
  container="$HOME/Library/Containers/${pair#*:}/Data"
  [ -d "$container/snapshot" ] || { note "{\"experiment\":\"app-sandbox-container-$name\",\"result\":\"no container was created\"}"; continue; }
  probe "isolation-app-sandbox-in-container-$name-start" "$out/sandboxed/$name" "$container/snapshot"
  for attempt in $attempts; do
    probe "isolation-app-sandbox-in-container-$name-$attempt" "$out/sandboxed/$name" "$container/adversarial" --attempt "$attempt" --args "$probe_args"
  done
done

if [ -n "${A3_SIGN_IDENTITY:-}" ]; then
  echo "== Developer ID signing with the hardened runtime"
  mkdir -p "$out/signed"
  cp "$out/sandboxed/byok-js-engine" "$out/sandboxed/byok-runner-node24" "$out/signed/"
  codesign --force --options runtime --timestamp --sign "$A3_SIGN_IDENTITY" --identifier com.aimpact.byok.a3.engine \
    --entitlements "$out/sandbox-engine.plist" "$out/signed/byok-js-engine"
  codesign --force --options runtime --timestamp --sign "$A3_SIGN_IDENTITY" --identifier com.aimpact.byok.a3.runner \
    --entitlements "$out/sandbox-sea.plist" "$out/signed/byok-runner-node24"
  for file in "$out/signed"/byok-*; do
    verify="$(codesign --verify --strict --verbose=2 "$file" 2>&1 | tr '\n' ' ' | sed 's/"/\\"/g')"
    assess="$(spctl --assess --type execute --verbose=4 "$file" 2>&1 | tr '\n' ' ' | sed 's/"/\\"/g')"
    note "{\"experiment\":\"sign-$(basename "$file")\",\"codesignVerify\":\"$verify\",\"spctl\":\"$assess\"}"
  done
  if [ -n "${A3_NOTARY_PROFILE:-}" ]; then
    echo "== notarization (bare Mach-O files cannot be stapled; the ticket is fetched online on first run)"
    ditto -c -k --keepParent "$out/signed" "$out/signed.zip"
    submit="$(xcrun notarytool submit "$out/signed.zip" --keychain-profile "$A3_NOTARY_PROFILE" --wait --output-format json 2>&1 | tail -1)"
    note "{\"experiment\":\"notarize\",\"result\":${submit:-null}}"
    for file in "$out/signed"/byok-*; do
      assess="$(spctl --assess --type execute --verbose=4 "$file" 2>&1 | tr '\n' ' ' | sed 's/"/\\"/g')"
      note "{\"experiment\":\"notarized-spctl-$(basename "$file")\",\"spctl\":\"$assess\"}"
    done
  fi
  isolation developer-id "$out/signed/byok-js-engine" "$out/signed/byok-runner-node24"
fi

tar -czf "$out/evidence.tar.gz" -C "$out" evidence.jsonl
echo "== done: $out/evidence.tar.gz"
