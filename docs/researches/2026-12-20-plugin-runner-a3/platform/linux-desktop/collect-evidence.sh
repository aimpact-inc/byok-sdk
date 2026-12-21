#!/usr/bin/env bash
# A3 Linux desktop evidence procedure (#3413). The research VM has no AppArmor, no systemd user session
# and no cgroup v2 controllers, so it cannot show what a stock desktop does. Not run on a desktop yet; a
# GitHub-hosted Ubuntu 24.04 runner runs it in .github/workflows/plugin-runner-a3-evidence.yml.
# Answers on a stock Ubuntu 24.04 desktop (amd64): does the AppArmor user-namespace restriction stop the
# bubblewrap backend, does the Landlock backend (no namespace needed) still hold at the desktop kernel's
# Landlock ABI, and do systemd's delegated cgroup v2 controllers give the Host its budgets without root.
#
#   bash docs/researches/2026-12-20-plugin-runner-a3/platform/linux-desktop/collect-evidence.sh [OUT]
#
# Run as the desktop user from a checkout with the workspace installed and built. Needs Node 24 on PATH,
# cargo, cc, xz and bubblewrap (sudo apt-get install -y bubblewrap). With A3_APPARMOR_PROFILE=1 it also
# installs, with sudo, an AppArmor profile that grants `userns` to /usr/bin/bwrap, the proposal's first way
# out, runs the evidence again and removes the profile. A product would profile its own helper path.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
research="$(cd "$here/../.." && pwd)"
out="${1:-$(mktemp -d /var/tmp/byok-a3-desktop.XXXXXX)}"
mkdir -p "$out"
[ "$(id -u)" != 0 ] || { echo "run this as the desktop user, not root" >&2; exit 1; }

fact() { printf '%-44s %s\n' "$1" "$(sh -c "$2" 2>&1 | tr '\n' ' ')" | tee -a "$out/facts.txt"; }
: > "$out/facts.txt"
uid="$(id -u)"
fact os "grep PRETTY_NAME /etc/os-release"
fact kernel "uname -r"
fact lsm "cat /sys/kernel/security/lsm"
fact apparmor_restrict_unprivileged_userns "cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns"
fact apparmor_enabled "aa-enabled"
fact landlock_abi "python3 -I -c 'import ctypes;l=ctypes.CDLL(None,use_errno=True);print(l.syscall(444,None,0,1))'"
fact "unshare -Ur true" "unshare -Ur true && echo ok"
fact "bwrap --unshare-all true" "bwrap --unshare-all --ro-bind / / true && echo ok"
fact systemd "systemctl --version | head -1"
fact "user@ delegated controllers" "cat /sys/fs/cgroup/user.slice/user-$uid.slice/user@$uid.service/cgroup.controllers"
fact "delegated scope controllers" "systemd-run --user --scope -p Delegate=yes --quiet sh -c 'cat /sys/fs/cgroup\$(sed -n s/^0:://p /proc/self/cgroup)/cgroup.controllers'"

# The harness needs memory, pids and cpu delegated to it; a user scope with Delegate=yes provides them.
run() { systemd-run --user --scope -p Delegate=yes --quiet env PATH="$PATH" bash "$research/run.sh" "$1"; }

echo "== evidence run as the desktop user (case 1 records the network interfaces it saw)"
run "$out/run"

if [ "${A3_APPARMOR_PROFILE:-0}" = 1 ]; then
  profile=/etc/apparmor.d/byok-a3-bwrap
  echo "== the same run with an AppArmor profile granting userns to bwrap"
  # Same shape as the per-application profiles Ubuntu ships in apparmor 4.0 (for example `chrome`).
  sudo tee "$profile" >/dev/null <<'PROFILE'
abi <abi/4.0>,
include <tunables/global>

profile byok-a3-bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,
}
PROFILE
  sudo apparmor_parser -r "$profile"
  fact "bwrap with profile" "bwrap --unshare-all --ro-bind / / true && echo ok"
  run "$out/run-apparmor-profile" || true
  sudo apparmor_parser -R "$profile"
  sudo rm -f "$profile"
fi

tar -czf "$out/evidence.tar.gz" -C "$out" facts.txt $(cd "$out" && ls -d run*/results-*.json run*/sizes.txt 2>/dev/null)
echo "== done: $out/evidence.tar.gz"
