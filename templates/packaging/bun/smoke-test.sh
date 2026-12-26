#!/usr/bin/env bash
set -euo pipefail

# templates/packaging/bun/smoke-test.sh
#
# Proves the M3-K packageability guarantee for the bun-compile path: builds
# examples/packaging/launcher.ts into a single bun-compiled executable (via
# build.sh) and runs it twice from an isolated directory with no
# node_modules of its own (simulating "shipped to an end user's machine") --
#
#   1. with pi genuinely unreachable and no BYOK_PI_BIN set -- must exit 0
#      and report piDetect.kind === 'probe-failed'. This proves the external runtime
#      lookup remains fail-closed under a real single-file bundle.
#   2. with BYOK_PI_BIN pointing at a stub pi script -- must exit 0 and
#      report piDetect.kind === 'available'. This proves the override seam still
#      works correctly once bundled (pi is "picked up" when actually there).
#
# A crash on run 1 (any nonzero exit, or no BYOK_PACKAGING_PROBE marker line
# printed at all) is the CRITICAL escalation this recipe exists to catch --
# see examples/packaging/launcher.ts and
# packages/worker/src/adapters/pi/resolve-bin.ts for the boundary being proven.
#
# Usage: templates/packaging/bun/smoke-test.sh
#   (no args -- LAUNCHER_ENTRY / BUN_BIN env vars override the defaults)

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
ENTRY="${LAUNCHER_ENTRY:-$REPO_ROOT/examples/packaging/launcher.ts}"

OS="${RUNNER_OS:-}"
if [ -z "$OS" ]; then
  case "$(uname -s)" in
    Darwin) OS=macOS ;;
    MINGW*|MSYS*|CYGWIN*) OS=Windows ;;
    *) OS=Linux ;;
  esac
fi

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/byok-bun-smoke.XXXXXX")"
trap 'rm -rf "$WORK_DIR"' EXIT

echo "==> building"
"$SCRIPT_DIR/build.sh" "$ENTRY" "$WORK_DIR/build"

if [ "$OS" = "Windows" ]; then
  BIN="$WORK_DIR/build/launcher-bun.exe"
else
  BIN="$WORK_DIR/build/launcher-bun"
fi

# Isolated run directory: copy the standalone executable out to a location
# with no node_modules of its own in its ancestor chain, matching a shipped
# product binary whose required Pi runtime must be injected as a sidecar.
ISOLATED_DIR="$WORK_DIR/isolated-run"
mkdir -p "$ISOLATED_DIR"
RUN_BIN="$ISOLATED_DIR/$(basename "$BIN")"
cp "$BIN" "$RUN_BIN"
chmod +x "$RUN_BIN" 2>/dev/null || true

if [ "$OS" = "Windows" ]; then
  # Node/Bun execFile cannot execute a .cmd file directly without enabling a
  # shell. The product intentionally does not enable a shell for runtime
  # adapters, so the smoke must inject the same kind of native executable a
  # shipped Windows sidecar would provide.
  STUB_SOURCE="$WORK_DIR/stub-pi.ts"
  STUB="$WORK_DIR/stub-pi.exe"
  cat > "$STUB_SOURCE" <<'EOF'
if (process.argv.includes('--version')) {
  console.error('stub-pi 0.0.0-test');
  process.exit(0);
}
console.error(`stub-pi: unsupported args: ${process.argv.slice(1).join(' ')}`);
process.exit(1);
EOF
  "${BUN_BIN:-bun}" build "$STUB_SOURCE" --compile --outfile "$STUB"
else
  STUB="$WORK_DIR/stub-pi"
  cat > "$STUB" <<'EOF'
#!/usr/bin/env bash
if [ "$1" = "--version" ]; then
  echo "stub-pi 0.0.0-test" >&2
  exit 0
fi
echo "stub-pi: unsupported args: $*" >&2
exit 1
EOF
  chmod +x "$STUB"
fi

# $1=label $2=expected piDetect.kind ("available"/"probe-failed") $3=output file $4=exit code
assert_probe() {
  local label="$1" expected_kind="$2" out="$3" exit_code="$4"
  local line
  line="$(grep -m1 '^BYOK_PACKAGING_PROBE ' "$out" || true)"
  if [ "$exit_code" -ne 0 ] || [ -z "$line" ]; then
    echo "FAIL [$label]: exited $exit_code with no clean probe marker."
    echo "CRITICAL: pi resolution did not degrade catchably under bun --compile. Full output:"
    cat "$out"
    exit 1
  fi
  local json ok kind
  json="${line#BYOK_PACKAGING_PROBE }"
  ok="$(node -e "console.log(JSON.parse(process.argv[1]).ok)" "$json")"
  kind="$(node -e "console.log(JSON.parse(process.argv[1]).piDetect.kind)" "$json")"
  if [ "$ok" != "true" ] || [ "$kind" != "$expected_kind" ]; then
    echo "FAIL [$label]: expected ok=true piDetect.kind=$expected_kind, got: $json"
    exit 1
  fi
  echo "PASS [$label]: piDetect.kind=$kind ($json)"
}

echo "==> scenario 1: pi absent (isolated dir, no BYOK_PI_BIN)"
OUT1="$WORK_DIR/out1.log"
EXIT1=0
( cd "$ISOLATED_DIR" && "./$(basename "$RUN_BIN")" ) >"$OUT1" 2>&1 || EXIT1=$?
assert_probe "pi-sidecar-missing" "probe-failed" "$OUT1" "$EXIT1"

echo "==> scenario 2: BYOK_PI_BIN stub (pi picked up)"
OUT2="$WORK_DIR/out2.log"
EXIT2=0
( cd "$ISOLATED_DIR" && BYOK_PI_BIN="$STUB" "./$(basename "$RUN_BIN")" ) >"$OUT2" 2>&1 || EXIT2=$?
assert_probe "pi-stub-picked-up" "available" "$OUT2" "$EXIT2"

echo "==> bun packageability smoke: PASS"
