#!/usr/bin/env bash
# Every test of this repo, one after another, with a verdict per suite (`make full`).
#
# Order: unit tests, syntax check, smoke, tenancy, the API suites, the browser (UI) suites, node-outputs, the node-registry
# expiry run (it stops a worker for a while, so it comes last among the functional runs) and, only with ALLOW_LOAD=true,
# the load profiles. A failing suite never stops the run: every suite runs, a table of verdicts is printed at the end and
# the exit code is 1 when any suite FAILED.
#
# It never starts, stops or changes the docker-compose stack by itself (the registry-ttl suite and the load profiles do what
# their own scripts do). Start the stack first: `make up`, then the compose workbench and nginx
# (`docker compose -f docker/docker-compose.yml --env-file docker/.env up -d continuum-workbench nginx`).
#
# Verdicts: PASS (exit 0), FAIL (non-zero exit), SKIP (the suite said it skipped itself, or it was not selected / not
# allowed). The full output of each suite is in $FULL_LOG_DIR/<suite>.log (default reports/full-<timestamp>, git-ignored).
#
# Env: ONLY=<comma list of suite names> runs just those (names are the first column of the table, for example
# `ONLY=api/loops,ui/loops`), SKIP_SUITES=<comma list> leaves some out, FULL_LOG_DIR, ALLOW_LOAD=true (also runs
# LOAD_PROFILES, default "throughput stress spike soak", and the noisy-neighbour run), WORKBENCH_URL / PASSTHROUGH as for
# `make ui`, plus everything ./run.sh and the suites read.
set -uo pipefail
cd "$(dirname "$0")/.."

API_SUITES=(workflow workflow-partial runs schedules node-explorer data node-run-folders credentials loops forwarded-prefix cluster-manager)
UI_SUITES=(loops loops-dialog canvas-theia-theme schedule-groups node-docs terminate-status partial-run-status partial-run-editor node-availability)
LOAD_PROFILES=${LOAD_PROFILES:-throughput stress spike soak}

LOG_DIR=${FULL_LOG_DIR:-reports/full-$(date +%Y%m%d-%H%M%S)}
mkdir -p "$LOG_DIR"

WORKBENCH_URL=${WORKBENCH_URL:-http://127.0.0.1:3002}
export WORKBENCH_URL
export PASSTHROUGH=${PASSTHROUGH:-1}
API_URL=${API_SERVER_URL:-http://localhost:8080}

# A workbench other than the compose nginx is refused, as in `make ui`.
case "$WORKBENCH_URL" in
  http://127.0.0.1:3002|http://localhost:3002) ;;
  *) [ "${ALLOW_HOST_WORKBENCH:-}" = true ] || {
       echo "full: WORKBENCH_URL=$WORKBENCH_URL is not the compose nginx (http://127.0.0.1:3002); set ALLOW_HOST_WORKBENCH=true to test a host workbench" >&2
       exit 2; } ;;
esac

NAMES=(); VERDICTS=(); SECONDS_TAKEN=(); NOTES=()

selected() { # $1 = suite name
  local n=$1 x
  if [ -n "${ONLY:-}" ]; then
    local hit=1
    IFS=, read -ra want <<<"$ONLY"
    for x in "${want[@]}"; do [ "$x" = "$n" ] && hit=0; done
    [ $hit -eq 0 ] || return 1
  fi
  if [ -n "${SKIP_SUITES:-}" ]; then
    IFS=, read -ra drop <<<"$SKIP_SUITES"
    for x in "${drop[@]}"; do [ "$x" = "$n" ] && return 1; done
  fi
  return 0
}

record() { NAMES+=("$1"); VERDICTS+=("$2"); SECONDS_TAKEN+=("$3"); NOTES+=("$4"); }

# run <name> <command...>: runs it with its output in the log, records PASS / FAIL / SKIP.
run() {
  local name=$1; shift
  selected "$name" || return 0
  local log="$LOG_DIR/${name//\//_}.log" start=$SECONDS rc
  echo "=== $name"
  # ONLY picks suites here; the browser suites would read it as a scenario filter and refuse the suite name.
  env -u ONLY "$@" >"$log" 2>&1
  rc=$?
  local took=$((SECONDS - start)) verdict note=""
  if [ $rc -ne 0 ]; then
    verdict=FAIL; note="exit $rc"
  elif ! grep -q '✓' "$log" && grep -qE 'SKIPPED: ' "$log"; then
    verdict=SKIP; note=$(grep -m1 -E 'SKIPPED: ' "$log" | sed 's/^.*SKIPPED: /SKIPPED: /' | cut -c1-100)
  else
    verdict=PASS
  fi
  echo "    $verdict (${took}s)${note:+ - $note}"
  record "$name" "$verdict" "$took" "$note"
}

skip() { # $1 = name, $2 = reason
  selected "$1" || return 0
  echo "=== $1"; echo "    SKIP - $2"
  record "$1" SKIP 0 "$2"
}

# --- preflight: the stack must be up; nothing is started here ------------------------------------------------------
preflight_ok=true
need_stack=false
for n in smoke tenancy registry-ttl protobuf-runtime load/noisy "${API_SUITES[@]/#/api/}" "${UI_SUITES[@]/#/ui/}" ui/node-outputs; do selected "$n" && need_stack=true; done
if $need_stack && ! curl -fsS -o /dev/null "$API_URL/actuator/health" 2>/dev/null; then
  echo "full: the api-server is not reachable at $API_URL. Start the stack first (make up)." >&2
  preflight_ok=false
fi
need_ui=false
for s in "${UI_SUITES[@]}" node-outputs; do selected "ui/$s" && need_ui=true; done
if $need_ui && ! curl -fsS -o /dev/null "$WORKBENCH_URL" 2>/dev/null; then
  echo "full: the workbench is not reachable at $WORKBENCH_URL. Start the compose workbench and nginx first (see the header of scripts/full.sh)." >&2
  preflight_ok=false
fi
$preflight_ok || exit 2

echo "full: logs in $LOG_DIR"

# --- unit tests and syntax ------------------------------------------------------------------------------------------
run unit npm test
run check npm run check

# --- k6 suites against the running stack --------------------------------------------------------------------------
run smoke ./run.sh smoke --quiet
run tenancy ./run.sh tenancy --quiet
for s in "${API_SUITES[@]}"; do run "api/$s" ./run.sh "suites/api/$s.js" --quiet; done

# --- browser suites against the compose workbench -----------------------------------------------------------------
for s in "${UI_SUITES[@]}"; do run "ui/$s" node "suites/ui/$s.mjs"; done
run ui/node-outputs node suites/ui/node-outputs.mjs

# --- node registry expiry (stops the feature-base worker for a few minutes, restores it at the end) ---------------
run registry-ttl ./scripts/registry-ttl.sh

# --- protobuf runtime check: a finished and a cancelled run, then a read-only scan of the container logs ---------
run protobuf-runtime make protobuf-runtime

# --- load (opt-in: it creates workflows, files and rows that cannot be deleted) --------------------------------
if [ "${ALLOW_LOAD:-}" = true ]; then
  for p in $LOAD_PROFILES; do run "load/$p" env PROFILE="$p" ./run.sh load; done
  run load/noisy ./run.sh noisy
else
  for p in $LOAD_PROFILES; do skip "load/$p" "load tests are opt-in: set ALLOW_LOAD=true"; done
  skip load/noisy "load tests are opt-in: set ALLOW_LOAD=true"
fi

# --- verdicts ---------------------------------------------------------------------------------------------------------
pass=0; fail=0; skipped=0
echo
echo "================ full run: verdict per suite ================"
printf '%-26s %-7s %8s  %s\n' SUITE VERDICT TIME NOTE
for i in "${!NAMES[@]}"; do
  printf '%-26s %-7s %7ss  %s\n' "${NAMES[$i]}" "${VERDICTS[$i]}" "${SECONDS_TAKEN[$i]}" "${NOTES[$i]}"
  case "${VERDICTS[$i]}" in PASS) pass=$((pass + 1));; FAIL) fail=$((fail + 1));; *) skipped=$((skipped + 1));; esac
done
echo "-------------------------------------------------------------"
echo "PASS $pass   FAIL $fail   SKIP $skipped   (logs: $LOG_DIR)"
if [ $fail -gt 0 ]; then
  echo "VERDICT: FAIL"
  for i in "${!NAMES[@]}"; do [ "${VERDICTS[$i]}" = FAIL ] && echo "  - ${NAMES[$i]}: see $LOG_DIR/${NAMES[$i]//\//_}.log"; done
  exit 1
fi
echo "VERDICT: PASS"
