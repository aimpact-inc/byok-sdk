#!/usr/bin/env bash
set -euo pipefail

# templates/packaging/sea/smoke-test.sh
#
# Proves the M3-K packageability guarantee for the Node SEA path: builds
# examples/packaging/launcher.ts into a single Node SEA executable (via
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
# Usage: templates/packaging/sea/smoke-test.sh
#   (no args -- LAUNCHER_ENTRY / ESBUILD_BIN env vars override the defaults)
#   SEA_SMOKE_EVIDENCE_DIR optionally retains all artifacts in a new directory.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
ENTRY="${LAUNCHER_ENTRY:-$REPO_ROOT/examples/packaging/launcher.ts}"

# esbuild resolution (Bun workspace binary by default, or $ESBUILD_BIN override) is
# handled inside build.sh -- see its comments for why a plain `esbuild` on
# PATH can't be assumed here.

OS="${RUNNER_OS:-}"
if [ -z "$OS" ]; then
  case "$(uname -s)" in
    Darwin) OS=macOS ;;
    MINGW*|MSYS*|CYGWIN*) OS=Windows ;;
    *) OS=Linux ;;
  esac
fi

if [ "${SEA_SMOKE_EVIDENCE_DIR+x}" = x ]; then
  # Never reuse or remove caller files. mkdir (without -p) also rejects an
  # existing directory or symlink atomically. The parent must already exist.
  if ! mkdir -m 700 -- "$SEA_SMOKE_EVIDENCE_DIR"; then
    echo "FAIL: SEA_SMOKE_EVIDENCE_DIR must name a new directory" >&2
    exit 1
  fi
  WORK_DIR="$(cd "$SEA_SMOKE_EVIDENCE_DIR" && pwd -P)"
  echo "==> retaining smoke evidence in $WORK_DIR"
else
  WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/byok-sea-smoke.XXXXXX")"
  trap 'rm -rf "$WORK_DIR"' EXIT
fi

echo "==> building"
"$SCRIPT_DIR/build.sh" "$ENTRY" "$WORK_DIR/build"

if [ "$OS" = "Windows" ]; then
  BIN="$WORK_DIR/build/launcher-sea.exe"
else
  BIN="$WORK_DIR/build/launcher-sea"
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
  # NOT a .cmd/.bat here on purpose: pi-adapter.ts's detect() calls Node's
  # `child_process.execFile(bin.command, ['--version'])` with no
  # `shell: true` -- Windows can't CreateProcess a .cmd/.bat directly
  # without a shell. Detection reports the observed OS failure kind; it
  # does not infer a cause from the file extension. A copy of node.exe is
  # a genuine executable that answers --version successfully, so it is a
  # fair stand-in for "a real pi binary" for this smoke's purposes.
  STUB="$WORK_DIR/stub-pi.exe"
  node -e "require('fs').copyFileSync(process.execPath, process.argv[1])" "$STUB"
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

# BYOK_PI_BIN's value is read by the compiled binary's own native
# execFile() -- like sea-config.json's "main"/"output" (see build.sh), a
# git-bash-style "/tmp/..." path in an env var's *value* is not guaranteed
# to be translated the way a bare argv token passed to a recognized native
# exe is, so convert to a native Windows path defensively.
STUB_ENV_VALUE="$STUB"
if [ "$OS" = "Windows" ] && command -v cygpath >/dev/null 2>&1; then
  STUB_ENV_VALUE="$(cygpath -w "$STUB")"
fi

# $1=label $2=expected piDetect.kind ("available"/"probe-failed") $3=output file $4=exit code
assert_probe() {
  local label="$1" expected_kind="$2" out="$3" exit_code="$4"
  local line
  line="$(grep -m1 '^BYOK_PACKAGING_PROBE ' "$out" || true)"
  if [ "$exit_code" -ne 0 ] || [ -z "$line" ]; then
    echo "FAIL [$label]: exited $exit_code with no clean probe marker."
    echo "CRITICAL: pi resolution did not degrade catchably under Node SEA. Full output:"
    cat "$out"
    exit 1
  fi
  local json ok kind daemon_status_ok
  json="${line#BYOK_PACKAGING_PROBE }"
  ok="$(node -e "console.log(JSON.parse(process.argv[1]).ok)" "$json")"
  kind="$(node -e "console.log(JSON.parse(process.argv[1]).piDetect.kind)" "$json")"
  if [ "$ok" != "true" ] || [ "$kind" != "$expected_kind" ]; then
    echo "FAIL [$label]: expected ok=true piDetect.kind=$expected_kind, got: $json"
    exit 1
  fi
  daemon_status_ok="$(node -e 'const status = JSON.parse(process.argv[1]).daemonStatus; console.log(status !== null && typeof status === "object" && status.paired === false && status.lifecycle !== null && typeof status.lifecycle === "object" && status.lifecycle.phase === "stopped")' "$json")"
  if [ "$daemon_status_ok" != "true" ]; then
    echo "FAIL [$label]: expected daemonStatus paired=false lifecycle.phase=stopped, got: $json"
    exit 1
  fi
  echo "PASS [$label]: piDetect.kind=$kind ($json)"
}

echo "==> scenario 1: pi absent (isolated dir, no BYOK_PI_BIN)"
OUT1="$WORK_DIR/out1.log"
EXIT1=0
( cd "$ISOLATED_DIR" && "./$(basename "$RUN_BIN")" ) >"$OUT1" 2>&1 || EXIT1=$?
printf '%s\n' "$EXIT1" > "$WORK_DIR/out1.exit-code"
assert_probe "pi-sidecar-missing" "probe-failed" "$OUT1" "$EXIT1"

echo "==> scenario 2: BYOK_PI_BIN stub (pi picked up)"
OUT2="$WORK_DIR/out2.log"
EXIT2=0
( cd "$ISOLATED_DIR" && BYOK_PI_BIN="$STUB_ENV_VALUE" "./$(basename "$RUN_BIN")" ) >"$OUT2" 2>&1 || EXIT2=$?
printf '%s\n' "$EXIT2" > "$WORK_DIR/out2.exit-code"
assert_probe "pi-stub-picked-up" "available" "$OUT2" "$EXIT2"

echo "==> Node SEA packageability smoke: PASS"
