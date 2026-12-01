#!/usr/bin/env bash
# Node-registry expiry against the local compose stack (`make registry-ttl`):
#   1. recreates continuum-message-bridge, continuum-orchestration-service and continuum-feature-base with the short
#      timing of docker/docker-compose.registry-ttl.yml (heartbeat 5 s, time to live 15 s);
#   2. phase renewal   - normal running for more than three TTLs, nothing may drop out of the palette;
#   3. stops continuum-feature-base, phase hidden - its nodes disappear from the palette, nothing else changes;
#   4. starts it again, phase returned - the nodes come back, every answer equals the one before;
#   5. publishes a registration WITHOUT a TTL (older SDK) for a synthetic node, phase legacy - stored but never listed;
#   6. publishes the same node WITH a TTL, phase legacy-ttl - listed, then hidden again after the TTL.
# An exit trap always starts the feature-base worker again and recreates the three services without the overlay (set
# KEEP_OVERLAY=true to leave them on the short timing). It never runs `down` and never removes a volume.
#
# It stops a worker and empties the palette for a few minutes, so it is NOT part of `make api` and refuses a target
# that is not this machine. The stack must already be up (`make up`) on images built from a platform with the node
# registry expiry (see README, "Test the node registry expiry"); set CONTINUUM_PLATFORM_VERSION the same way as for
# `make up`. The synthetic node stays in the registry afterwards (nothing is deleted by design) but is hidden.
#
# Needs: docker compose, k6, node. Env (all optional): REGISTRY_INTERVAL_SEC (5), REGISTRY_TTL_SEC (15),
# REGISTRY_MARGIN_SEC (10), REGISTRY_WORKER_START_SEC (90), REGISTRY_BASELINE_TIMEOUT_SEC (150),
# REGISTRY_PROBE_TTL_SEC (30); keep the first two equal to the overlay. Also API_SERVER_URL as for ./run.sh.
set -euo pipefail
cd "$(dirname "$0")/.."

# --- Preconditions ----------------------------------------------------------------------------------------------
# Every tool the run needs must be there before anything on the stack is touched.
for tool in docker k6 node; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "registry-ttl: '$tool' is required but not installed" >&2
    exit 127
  fi
done

# Use the `docker compose` plugin when present, otherwise the standalone `docker-compose` binary (as the Makefile does).
if docker compose version >/dev/null 2>&1; then
  COMPOSE_BIN=(docker compose)
else
  COMPOSE_BIN=(docker-compose)
fi
# BASE is the stack as `make up` starts it; OVERLAY adds the short heartbeat settings on top of it.
BASE=("${COMPOSE_BIN[@]}" -f docker/docker-compose.yml --env-file docker/.env)
OVERLAY=("${COMPOSE_BIN[@]}" -f docker/docker-compose.yml -f docker/docker-compose.registry-ttl.yml --env-file docker/.env)
# The three services that announce, store or relay node registrations and therefore get the short timing.
SERVICES=(continuum-message-bridge continuum-orchestration-service continuum-feature-base)

# The script stops a worker, so it only runs against this machine.
# Reduce API_SERVER_URL to its host name ("http://localhost:8080" -> "localhost") and refuse anything else.
api_url="${API_SERVER_URL:-http://localhost:8080}"
api_host="${api_url#*://}"
api_host="${api_host%%[:/]*}"
case "$api_host" in
  localhost|127.0.0.1) ;;
  *) echo "registry-ttl: refusing to run against '$api_host': it stops a worker of the stack it targets and only runs against localhost" >&2; exit 2 ;;
esac

# The stack must already be running: this script changes it, it does not start it.
if [ "$(docker inspect -f '{{.State.Running}}' continuum-api-server 2>/dev/null || echo false)" != "true" ]; then
  echo "registry-ttl: the stack is not running (no continuum-api-server container). Start it first: make up" >&2
  exit 2
fi

# --- Settings -----------------------------------------------------------------------------------------------------
# Defaults equal the overlay's values; they are exported so the k6 suite computes its deadlines from the same numbers.
: "${REGISTRY_INTERVAL_SEC:=5}"
: "${REGISTRY_TTL_SEC:=15}"
: "${REGISTRY_PROBE_TTL_SEC:=30}"
export REGISTRY_INTERVAL_SEC REGISTRY_TTL_SEC REGISTRY_PROBE_TTL_SEC

# The renewal phase writes its baseline here and the later phases read it. A fresh temporary directory is used so
# nothing of an earlier run is picked up.
STATE_DIR="$(mktemp -d)"
STATE_FILE="$STATE_DIR/baseline.json"
export REGISTRY_STATE_FILE="$STATE_FILE"
# TOUCHED: set once the stack has been changed, so the exit trap only restores what was actually changed.
TOUCHED=0
CURRENT_PHASE="(none)"

# --- Restore on exit ----------------------------------------------------------------------------------------------
# Runs on every exit (success, failed phase, Ctrl-C): start the worker again, put the three services back on their
# normal timing, remove the temporary baseline file, and keep the original exit status.
restore() {
  local status=$?
  trap - EXIT
  if [ "$TOUCHED" = 1 ]; then
    echo "=== registry-ttl: restoring the stack"
    # The worker may be stopped (a phase failed while it was down): start it with the overlay's settings first.
    "${OVERLAY[@]}" start continuum-feature-base || true
    # Then re-create the three services from the main file alone, i.e. without the overlay (unless asked to keep it).
    if [ "${KEEP_OVERLAY:-false}" != "true" ]; then
      "${BASE[@]}" up -d --no-deps --force-recreate "${SERVICES[@]}" || true
    fi
  fi
  # Remove only the files this run created (never a recursive delete).
  rm -f "$STATE_FILE"
  rmdir "$STATE_DIR" 2>/dev/null || true
  if [ "$status" -ne 0 ]; then
    echo "registry-ttl: FAILED in phase $CURRENT_PHASE (exit $status)" >&2
  fi
  exit "$status"
}
trap restore EXIT
# Turn an interrupt into a normal exit so the EXIT trap above still runs.
trap 'exit 130' INT TERM

# --- Helpers ------------------------------------------------------------------------------------------------------
# Runs one phase of the k6 suite. With `set -e` a failing phase ends the script (and triggers the restore).
run_phase() {
  CURRENT_PHASE="$1"
  echo "=== registry-ttl: phase $1"
  PHASE="$1" ./run.sh suites/api/node-registry-ttl.js --quiet
}

# Publishes one registration of the synthetic probe node straight onto the registration topic.
# kind = legacy (previous schema, no TTL) or ttl (current schema, REGISTRY_PROBE_TTL_SEC).
publish_probe() {
  local kind="$1" schema message topic
  # The schema and the message come from the pure builder in lib/registryprobe.js (through the small CLI).
  schema="$(node scripts/registry-probe.mjs schema "$kind")"
  message="$(node scripts/registry-probe.mjs message "$kind" "$REGISTRY_PROBE_TTL_SEC")"
  topic="$(node scripts/registry-probe.mjs topic)"
  echo "=== registry-ttl: publishing a '$kind' registration of the probe node"
  # The Avro console producer runs inside the schema-registry container, where Kafka and the registry are reachable;
  # the message goes in on stdin (one JSON line).
  printf '%s\n' "$message" | "${BASE[@]}" exec -T schema-registry kafka-avro-console-producer \
    --broker-list kafka1:19092 --topic "$topic" \
    --property schema.registry.url=http://schema-registry:8080 \
    --property "value.schema=$schema"
}

# --- The run ------------------------------------------------------------------------------------------------------
echo "=== registry-ttl: this recreates ${SERVICES[*]} on the short heartbeat, stops continuum-feature-base for a while"
echo "    and publishes one synthetic node registration. Nothing is removed; the stack is restored at the end."
# From here on the stack is changed, so the exit trap must restore it.
TOUCHED=1
# Step 1: put the bridge, orchestrator and worker on the 5 s heartbeat / 15 s time to live.
"${OVERLAY[@]}" up -d --no-deps --force-recreate "${SERVICES[@]}"

# Step 2: normal running; nothing may drop out of the palette.
run_phase renewal

# Step 3: stop the worker; its nodes must expire out of the listings while lookups by id keep working.
echo "=== registry-ttl: stopping continuum-feature-base"
"${OVERLAY[@]}" stop continuum-feature-base
run_phase hidden

# Step 4: start the worker again; its nodes must return and every answer must match the baseline.
echo "=== registry-ttl: starting continuum-feature-base"
"${OVERLAY[@]}" start continuum-feature-base
run_phase returned

# Step 5: a registration without a time to live (older SDK) is stored but never listed.
publish_probe legacy
run_phase legacy

# Step 6: the same node announced with a time to live is listed, then expires again.
publish_probe ttl
run_phase legacy-ttl

echo "=== registry-ttl: all phases passed"
