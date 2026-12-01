#!/bin/bash
set -euo pipefail
result=$RUNNER_TEMP/evidence
mkdir -p "$result" "$GITHUB_WORKSPACE/node_modules"
ln -s "$HOME/.acdev/current/lib/acdev" "$GITHUB_WORKSPACE/node_modules/acdev"
cd "$result"
export HULY_EVIDENCE_DIR=$result
# Keep raw SDK output only on this discarded runner. It can contain authenticated
# URLs; only step verdicts, numeric scope counters and native frames are published.
set +e
timeout 35m bun "$GITHUB_WORKSPACE/tests/acceptance/installed.mjs" vm >"$RUNNER_TEMP/driver.log" 2>&1
driver=$?
set -e
grep -E '^PASS [1-5]:|^Huly windows: [0-9]+ and [0-9]+$' "$RUNNER_TEMP/driver.log" >steps.txt || :
cat steps.txt
acdev vm run 'cat /tmp/huly-scope-samples' >scopes.txt
if ((driver != 0)); then
  # Show the failing driver line without copying arbitrary error text, pages,
  # credentials, or the logged-in renderer DOM into a public artifact.
  { echo "Native driver exited $driver."
    grep -Eo '(scenario|guest-window|installed)\.mjs:[0-9]+(:[0-9]+)?' "$RUNNER_TEMP/driver.log" | head -n 4
  } >>steps.txt || :
  cat steps.txt
  acdev vm screenshot "$result/final-desktop.png"
  exit "$driver"
fi
for stage in {1..5}; do grep -q "^PASS $stage:" steps.txt; done
grep -q '^concurrent_scopes=2$' scopes.txt
grep -q 'limit=1073741824' scopes.txt
if grep -Eq ' limit=' scopes.txt && grep ' limit=' scopes.txt | grep -v ' limit=1073741824 '; then
  echo 'Unexpected app memory limit'; exit 1
fi
if grep -Eq 'oom_kill=[1-9]' scopes.txt; then echo 'The app scope reported an OOM kill'; exit 1; fi
acdev vm screenshot "$result/final-desktop.png"
