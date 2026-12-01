#!/bin/bash
set -euo pipefail
tmp=$RUNNER_TEMP
pkgs=$tmp/desktop-pkgs
mkdir -p "$pkgs" "$tmp/evidence"

base=https://pkgs.dopame.ai
curl --retry 2 -fsSL "$base/agentcomputer/acdes-0.0.11-1-x86_64.pkg.tar.zst" -o "$pkgs/acdes.pkg.tar.zst"
curl --retry 2 -fsSL "$base/agentcomputer-community/dopame-0.0.10-1-x86_64.pkg.tar.zst" -o "$pkgs/dopame.pkg.tar.zst"
acdev vm fetch --from-iso
# Refuse an updated ISO until explicitly tested against the target OS release.
grep -qx 'dopameos-20261122T062717Z-x86_64.from-iso.qcow2' "$ACDEV_VM_DIR/images/latest"
acdev vm start --headless --no-gl --share "$tmp/share" --resolution 1440x900 --wait 600
test "$(cat "$ACDEV_VM_DIR/run/accel")" = kvm
acdev vm provision --pkgs "$pkgs" --user tester --no-wifi --no-bluetooth --no-battery
acdev vm login tester
acdev vm mount
acdev vm push tests/acceptance/hosted/install-guest.sh /opt/acdev/huly-install-guest.sh
acdev vm run "sh /opt/acdev/huly-install-guest.sh"
acdev vm push tests/acceptance/hosted/scopes.sh /opt/acdev/huly-scope-observer.sh
acdev vm run --detach 'exec sh /opt/acdev/huly-scope-observer.sh >/tmp/huly-scope-samples'
echo 'Official Dopame OS booted on KVM with the packaged app installed.'
