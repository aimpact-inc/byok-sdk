#!/usr/bin/env bash
set -euo pipefail

# templates/packaging/sea/build.sh
#
# Reference recipe: bundle a BYOK SDK launcher entry point into a single
# Node.js "Single Executable Application" (SEA) binary -- the built-in
# `node --build-sea <sea-config.json>` flow documented at
# https://nodejs.org/api/single-executable-applications.html. This is the
# "Node-SEA" half of the M3-K packageability guarantee -- see
# examples/packaging/launcher.ts for what the entry point actually does and
# why, and templates/packaging/sea/README.md for the full copy-paste guide.
#
# Usage:
#   templates/packaging/sea/build.sh <entry.ts> <output-dir>
#
# Produces "<output-dir>/launcher-sea" (or "launcher-sea.exe" on Windows).
#
# First bundle as ESM so standard tree-shaking can remove helper branches
# unused by this launcher before imposing CommonJS parse restrictions.
# Then bundle that single intermediate as CJS for the existing SEA loader.
# Required top-level await still fails; there is no async wrapper or fallback.
# This launcher never evaluates the Pi host; see the README before running Pi
# from a CJS bundle (it needs an import.meta.url define).
# See the README for the measured Node/OS limits and sideEffects trust boundary.

ENTRY="${1:?usage: build.sh <entry.ts> <output-dir>}"
OUT_DIR="${2:?usage: build.sh <entry.ts> <output-dir>}"
mkdir -p "$OUT_DIR"

ESM_BUNDLE="$OUT_DIR/launcher-bundled.mjs"
ESM_META="$OUT_DIR/launcher-esm.meta.json"
BUNDLE="$OUT_DIR/launcher-bundled.cjs"
CJS_META="$OUT_DIR/launcher-cjs.meta.json"
SEA_CONFIG="$OUT_DIR/sea-config.json"
SEA_NODE_BIN="${SEA_NODE:-node}"

OS="${RUNNER_OS:-}"
if [ -z "$OS" ]; then
  case "$(uname -s)" in
    Darwin) OS=macOS ;;
    MINGW*|MSYS*|CYGWIN*) OS=Windows ;;
    *) OS=Linux ;;
  esac
fi

if [ "$OS" = "Windows" ]; then
  OUT_BIN="$OUT_DIR/launcher-sea.exe"
else
  OUT_BIN="$OUT_DIR/launcher-sea"
fi

# Resolve esbuild, in order:
#   1. $ESBUILD_BIN, if the caller set one explicitly.
#   2. The launcher's own package-local node_modules/.bin/esbuild -- this
#      recipe's own examples/packaging lists `esbuild` as a direct
#      devDependency for exactly this reason: Bun materializes a deterministic
#      .bin shim next to the entry point. If you copy this recipe, add `esbuild`
#      as a devDependency of your own launcher's package.json the same way.
ENTRY_DIR="$(cd "$(dirname "$ENTRY")" && pwd)"
if [ -n "${ESBUILD_BIN:-}" ]; then
  ESBUILD_CMD=("$ESBUILD_BIN")
elif [ -x "$ENTRY_DIR/node_modules/.bin/esbuild" ]; then
  ESBUILD_CMD=("$ENTRY_DIR/node_modules/.bin/esbuild")
else
  echo "FAIL: esbuild is unavailable; install it as a direct devDependency or set ESBUILD_BIN" >&2
  exit 1
fi
echo "==> bundling $ENTRY to a single ESM intermediate (${ESBUILD_CMD[*]})"
"${ESBUILD_CMD[@]}" "$ENTRY" --bundle --platform=node --format=esm --outfile="$ESM_BUNDLE" --metafile="$ESM_META" --sourcemap
echo "==> bundling ESM intermediate to CommonJS"
"${ESBUILD_CMD[@]}" "$ESM_BUNDLE" --bundle --platform=node --format=cjs --outfile="$BUNDLE" --metafile="$CJS_META" --sourcemap
echo "==> checking final CommonJS parse"
"$SEA_NODE_BIN" --check "$BUNDLE"

# On Windows, node.exe reads sea-config.json's "main"/"output" values
# through its own native file APIs, NOT through git-bash's MSYS path
# emulation -- unlike a path passed as a bare argv token (which git-bash
# auto-translates for a recognized native exe), a path embedded as JSON
# *text* is just a string to Node, so a git-bash-style "/tmp/..." path here
# fails with "Cannot read main script ...: no such file or directory" --
# empirically confirmed while building this recipe. Convert to a native
# Windows path (backslashes) via `cygpath -w`, then double the backslashes
# so the result is valid JSON string content.
json_path() {
  local p="$1"
  if [ "$OS" = "Windows" ] && command -v cygpath >/dev/null 2>&1; then
    p="$(cygpath -w "$p")"
  fi
  printf '%s' "${p//\\/\\\\}"
}

echo "==> building SEA executable ($SEA_NODE_BIN --build-sea)"
cat > "$SEA_CONFIG" <<EOF
{
  "main": "$(json_path "$BUNDLE")",
  "output": "$(json_path "$OUT_BIN")",
  "disableExperimentalSEAWarning": true
}
EOF
"$SEA_NODE_BIN" --build-sea "$SEA_CONFIG"

# --build-sea copies the source Node binary's mode bits; make the output
# owner-writable so codesign can sign it on macOS when Node is installed 0555.
chmod u+w "$OUT_BIN"

if [ "$OS" = "macOS" ]; then
  echo "==> re-signing (ad-hoc, macOS)"
  codesign --sign - "$OUT_BIN"
fi
# Windows: signing is optional (signtool, needs a real certificate) --
# Node's docs note the unsigned binary is still runnable. Left to the
# product's own release pipeline; out of scope here (Decision-6).

echo "==> built $OUT_BIN"
