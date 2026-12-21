#!/usr/bin/env bash
# A3 macOS evidence procedure (#3413). Written on Linux; its unsigned pass runs on GitHub-hosted macOS in
# .github/workflows/plugin-runner-a3-evidence.yml.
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

echo "== isolation under the App Sandbox, in an ad hoc signed app bundle"
# A bare Mach-O signed with the App Sandbox entitlement stops with SIGTRAP before main and gets no container
# (first run on macOS 15, 2026-12-21): the sandbox needs a bundle's Info.plist. Each runner goes in a minimal
# bundle, signed as one, and runs from inside it.
bundle() { # bundle <runner> <identifier> <entitlements>: prints the executable inside the bundle
  local name app
  name="$(basename "$1")"
  app="$out/bundles/$name.app"
  mkdir -p "$app/Contents/MacOS"
  cp "$1" "$app/Contents/MacOS/$name"
  cat > "$app/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>$2</string>
  <key>CFBundleExecutable</key><string>$name</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>LSUIElement</key><true/>
</dict></plist>
PLIST
  codesign --force --sign - --entitlements "$3" "$app" >&2
  echo "$app/Contents/MacOS/$name"
}
engine_app="$(bundle "$engine" com.aimpact.byok.a3.engine-app "$out/sandbox-engine.plist")"
sea_app="$(bundle "$sea" com.aimpact.byok.a3.runner-app "$out/sandbox-sea.plist")"
isolation app-sandbox-bundle "$engine_app" "$sea_app"
for pair in "$engine_app:com.aimpact.byok.a3.engine-app" "$sea_app:com.aimpact.byok.a3.runner-app"; do
  executable="${pair%%:*}"
  name="$(basename "$executable")"
  container="$HOME/Library/Containers/${pair#*:}/Data"
  [ -d "$container" ] || { note "{\"experiment\":\"app-sandbox-bundle-container-$name\",\"result\":\"no container was created\"}"; continue; }
  rm -rf "$container/snapshot" && cp -R "$plugin" "$container/snapshot"
  rm -rf "$container/adversarial" && cp -R "$adversarial" "$container/adversarial"
  probe "isolation-app-sandbox-bundle-in-container-$name-start" "$executable" "$container/snapshot"
  for attempt in $attempts; do
    probe "isolation-app-sandbox-bundle-in-container-$name-$attempt" "$executable" "$container/adversarial" --attempt "$attempt" --args "$probe_args"
  done
done

echo "== isolation under a Seatbelt profile (sandbox-exec), no signing"
# The App Sandbox needs a signed bundle; a Seatbelt profile applies to any process the Host starts. This one
# denies everything, then allows the runners, the fixtures, the system libraries and nothing that writes.
# The same rules twice: bare, then on top of Apple's own base profile (system.sb), which a deny-default profile
# normally imports for what every process needs to start. The bare one only shows why a start fails without it.
rules='(allow process-exec (subpath (param "BIN")))
(allow file-map-executable (subpath (param "BIN")) (subpath "/usr/lib") (subpath "/System"))
(allow file-read* (subpath (param "BIN")) (subpath (param "FIXTURES")))
(allow file-read* (subpath "/usr/lib") (subpath "/usr/share") (subpath "/System") (subpath "/private/var/db/dyld")
  (subpath "/private/var/db/timezone") (literal "/private/etc/localtime") (literal "/dev/urandom") (literal "/dev/random")
  (literal "/dev/null"))
(allow file-read-metadata)
(allow file-write-data (literal "/dev/null"))
(allow sysctl-read)
(allow process-info* (target self))
(allow signal (target self))'
printf '(version 1)\n(deny default)\n%s\n' "$rules" > "$out/runner-bare.sb"
printf '(version 1)\n(deny default)\n(import "system.sb")\n%s\n' "$rules" > "$out/runner.sb"
json_text() { node -e 'let text = ""; process.stdin.on("data", chunk => { text += chunk; }).on("end", () => console.log(JSON.stringify(text)));'; }
note "{\"experiment\":\"seatbelt-base-profiles\",\"list\":$(ls /System/Library/Sandbox/Profiles 2>&1 | json_text)}"
bare=(-- /usr/bin/sandbox-exec -D "BIN=$out/bin" -D "FIXTURES=$research/fixtures" -f "$out/runner-bare.sb")
probe "seatbelt-bare-start-$(basename "$engine")" "$engine" "$plugin" "${bare[@]}"
# Why the bare start ended: what the unified log says of it, and the newest crash report, which names the aborting
# image (the runner, or sandbox-exec before it).
sleep 5
note "{\"experiment\":\"seatbelt-bare-log\",\"log\":$(log show --style compact --last 30s --predicate 'eventMessage CONTAINS "byok-js-engine" OR eventMessage CONTAINS "sandbox-exec" OR process == "sandbox-exec"' 2>&1 | grep -v forbidden-sandbox-reinit | tail -40 | json_text)}"
report="$(ls -t "$HOME/Library/Logs/DiagnosticReports"/*.ips 2>/dev/null | head -1 || true)"
note "{\"experiment\":\"seatbelt-bare-crash-report\",\"file\":$(basename "${report:-none}" | json_text),\"report\":$( { [ -n "$report" ] && head -c 8000 "$report"; } | json_text)}"
seatbelt=(-- /usr/bin/sandbox-exec -D "BIN=$out/bin" -D "FIXTURES=$research/fixtures" -f "$out/runner.sb")
for runner in "$engine" "$sea"; do
  for i in 1 2 3 4 5; do probe "sandboxed-seatbelt-$(basename "$runner")-$i" "$runner" "$plugin" "${seatbelt[@]}"; done
done
isolation seatbelt "$engine" "$sea" "${seatbelt[@]}"
for runner in "$engine" "$sea"; do
  for attempt in heap-hog buffer-hog; do
    probe "memory-seatbelt-host-watchdog-$(basename "$runner")-$attempt" "$runner" "$adversarial" --attempt "$attempt" --timeout-ms 20000 \
      --watch-rss-mib 256 "${seatbelt[@]}"
  done
done

echo "== isolation under a deny-list Seatbelt profile (sandbox-exec), no signing"
# The weaker form: allow by default, then deny writes, the network, new processes, signals to others and reads
# under the home folder but for the runners and the fixtures. In SBPL the last matching rule wins.
cat > "$out/runner-denylist.sb" <<'SBPL'
(version 1)
(allow default)
(deny network*)
(deny file-write*)
(allow file-write-data (literal "/dev/null"))
(deny file-read* (subpath (param "HOME")))
(allow file-read* (subpath (param "BIN")) (subpath (param "FIXTURES")))
(deny process-fork)
(deny process-exec)
(allow process-exec (subpath (param "BIN")))
(deny signal)
(allow signal (target self))
SBPL
denylist=(-- /usr/bin/sandbox-exec -D "HOME=$HOME" -D "BIN=$out/bin" -D "FIXTURES=$research/fixtures" -f "$out/runner-denylist.sb")
isolation seatbelt-denylist "$engine" "$sea" "${denylist[@]}"
for runner in "$engine" "$sea"; do
  probe "memory-seatbelt-denylist-host-watchdog-$(basename "$runner")-heap-hog" "$runner" "$adversarial" --attempt heap-hog --timeout-ms 20000 \
    --watch-rss-mib 256 "${denylist[@]}"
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
