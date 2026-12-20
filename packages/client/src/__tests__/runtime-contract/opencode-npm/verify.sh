#!/usr/bin/env bash
# Use the built SDK and its installed OAR dependency. Each probe owns its HOME.
set -euo pipefail
umask 077
here=$(cd "$(dirname "$0")" && pwd -P)
if [[ $# == 0 ]]; then echo "Supply absolute OpenCode paths, --queue-only, --child-only or --adapter-only" >&2; exit 2; fi
only=
if [[ $# == 1 && "$1" == --*-only ]]; then
  case "$1" in --queue-only|--child-only|--adapter-only) only=$1; shift ;; *) exit 2 ;; esac
fi
for bin in "$@"; do [[ "$bin" == /* && -x "$bin" ]] || exit 2; done
root=$(mktemp -d /tmp/byok-oc-policy.XXXXXXXX)
trap 'rm -rf -- "$root"' EXIT
suite="$here"
run_probe() {
  sandbox=$(mktemp -d "$root/run.XXXXXXXX")
  mkdir "$sandbox/home" "$sandbox/tmp"
  env -i HOME="$sandbox/home" TMPDIR="$sandbox/tmp" LANG=en_US.UTF-8 PATH="$(dirname "$(command -v node)"):/usr/bin:/bin:/usr/sbin:/sbin" \
    node "$@"
}
if [[ -z "$only" || "$only" == --queue-only ]]; then run_probe "$suite/queue.mjs"; fi
if [[ -z "$only" || "$only" == --child-only ]]; then run_probe "$suite/child-order.mjs"; fi
if [[ -z "$only" || "$only" == --adapter-only ]]; then
  run_probe "$suite/adapter.mjs"
fi
for bin in "$@"; do run_probe "$suite/probe.mjs" "$bin"; done
