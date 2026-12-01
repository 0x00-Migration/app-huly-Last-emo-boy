#!/bin/sh
# Runs in the stock guest, outside the app; read only numeric cgroup evidence.
set -eu
uid=$(id -u tester)
parent=/sys/fs/cgroup/user.slice/user-${uid}.slice/user@${uid}.service/acdes.slice/acdes-agents.slice
while :; do
  count=0
  for scope in "$parent"/acdes-run-app::huly:*.scope; do
    [ -f "$scope/memory.max" ] || continue
    limit=$(cat "$scope/memory.max") || continue
    current=$(cat "$scope/memory.current") || continue
    peak=$(cat "$scope/memory.peak") || continue
    events=$(awk '$1=="high" || $1=="oom_kill" {printf " %s=%s",$1,$2}' "$scope/memory.events") || continue
    printf '%s %s limit=%s current=%s peak=%s%s\n' "$(date -u +%T)" "${scope##*/}" "$limit" "$current" "$peak" "$events"
    count=$((count+1))
  done
  if [ "$count" -gt 0 ]; then echo "concurrent_scopes=$count"; fi
  sleep 3
done
