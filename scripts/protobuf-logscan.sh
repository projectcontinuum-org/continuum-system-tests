#!/usr/bin/env bash
# Scans the logs of the platform containers of the local stack for protobuf runtime errors (`make protobuf-runtime` runs
# it after suites/api/protobuf-runtime.js). Read only: it calls `docker ps` and `docker logs`, never starts, stops or
# changes a container. Usage: scripts/protobuf-logscan.sh [since]
#   since  what `docker logs --since` accepts (a timestamp or a duration such as 30m); default: $PROTOBUF_SCAN_SINCE,
#          else 1h. The Makefile passes the time the suite started, so older log lines are not judged.
# Scanned: continuum-api-server, continuum-orchestration-service, continuum-message-bridge, continuum-credentials-server
# and every container whose name contains "worker" or starts with "continuum-feature-". The four platform services must
# be running, otherwise the scan fails (an absent container would otherwise read as a clean log).
# Exit code: 0 clean, 1 findings or a required container missing, 127 docker or node missing.
set -euo pipefail
cd "$(dirname "$0")/.."

since="${1:-${PROTOBUF_SCAN_SINCE:-1h}}"

# --- Preconditions
for tool in docker node; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "protobuf-logscan: '$tool' is required but not installed" >&2
    exit 127
  fi
done

# --- Select the containers to scan
running="$(docker ps --format '{{.Names}}')"
required=(continuum-api-server continuum-orchestration-service continuum-message-bridge continuum-credentials-server)
targets=()
for name in "${required[@]}"; do
  if ! grep -qx "$name" <<<"$running"; then
    echo "protobuf-logscan: required container '$name' is not running; start the stack first (make up)" >&2
    exit 1
  fi
  targets+=("$name")
done
# Worker containers: any name with "worker" or a feature image (feature-base, feature-cheminformatics, ...).
while IFS= read -r name; do
  [ -n "$name" ] && targets+=("$name")
done < <(grep -E 'worker|^continuum-feature-' <<<"$running" || true)

# --- Collect each log (stdout and stderr, since the last `since`) into a temp file, then judge them all in one node call
tmp="$(mktemp -d)"
# Remove only the log files this run wrote, then the (then empty) directory.
cleanup() { rm -f "$tmp"/*.log; rmdir "$tmp"; }
trap cleanup EXIT
specs=()
for name in "${targets[@]}"; do
  docker logs --since "$since" "$name" >"$tmp/$name.log" 2>&1
  specs+=("$name=$tmp/$name.log")
done

echo "protobuf-logscan: scanning ${#targets[@]} container(s) since $since: ${targets[*]}"
node scripts/protobuf-logscan.mjs "${specs[@]}"
