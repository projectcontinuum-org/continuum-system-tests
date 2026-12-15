.PHONY: up full full-docker shell-docker build-docker test-workflows ui ui-node-outputs pull down logs ps smoke tenancy api registry-ttl protobuf-runtime cluster-manager up-cluster-manager down-cluster-manager load noisy test check

# Use the `docker compose` plugin when present, otherwise the standalone `docker-compose` binary (for example a
# Homebrew install where the plugin directory is not registered in ~/.docker/config.json).
COMPOSE_BIN := $(shell docker compose version >/dev/null 2>&1 && echo "docker compose" || echo "docker-compose")
COMPOSE = $(COMPOSE_BIN) -f docker/docker-compose.yml --env-file docker/.env

# Infra + platform services + feature-base worker. Workbench, nginx and cheminformatics are not needed for the tests.
SERVICES = postgresql temporal temporal-search-attributes-init mosquitto kafka schema-registry minio \
	continuum-api-server continuum-orchestration-service continuum-message-bridge continuum-credentials-server \
	continuum-feature-base

up: test-workflows
	$(COMPOSE) up -d --wait $(SERVICES)

# The tracked test workflows live in fixtures/test-workflows/. The workbench container mounts the git-ignored
# docker/example-workflows/ as its workspace, so copy them there before the stack (or a workbench) starts.
test-workflows:
	mkdir -p docker/example-workflows
	cp fixtures/test-workflows/*.cwf docker/example-workflows/

# Pull (or re-pull) the images for the services above without starting anything. Layers that were already
# downloaded are reused, so this resumes after a failed pull (for example a full disk).
pull:
	$(COMPOSE) pull $(SERVICES)

down:
	$(COMPOSE) down -v

ps:
	$(COMPOSE) ps

logs:
	$(COMPOSE) logs -f --tail=100 $(SERVICES)

smoke:
	./run.sh smoke

tenancy:
	./run.sh tenancy

# Every suite under suites/api/, one after another. Stops at the first failing suite.
API_SUITES = workflow workflow-partial runs schedules node-explorer data node-run-folders credentials loops forwarded-prefix
api:
	@set -e; for s in $(API_SUITES); do echo "=== api/$$s"; ./run.sh suites/api/$$s.js --quiet; done

# Node-registry expiry (suites/api/node-registry-ttl.js). NOT part of `api`: it recreates the message-bridge, the
# orchestration service and the feature-base worker on a 5 s heartbeat, stops the feature-base worker for a while (the
# palette is empty meanwhile) and publishes one synthetic node registration. The stack must be up (`make up`) on images
# built from a platform that has the expiry; the script restores the services when it ends. Needs docker, k6 and node.
registry-ttl:
	./scripts/registry-ttl.sh

# Protobuf runtime check (suites/api/protobuf-runtime.js): a worker-served run to FINISHED with stored output and a cancelled
# run, then a scan of the container logs of the platform services and workers since the suite started for protobuf and linkage
# errors (scripts/protobuf-logscan.sh; read only). NOT part of `api`: the scan judges whole container logs and k6 cannot read
# docker logs, so it is its own target (`make full` runs it). The stack must be up (`make up`). Needs docker, k6 and node.
protobuf-runtime:
	@since=$$(date -u +%Y-%m-%dT%H:%M:%SZ); ./run.sh suites/api/protobuf-runtime.js --quiet && ./scripts/protobuf-logscan.sh "$$since"

# The cluster-manager is optional and not part of `make up`. This starts it next to the running stack. Without a
# Kubernetes cluster it still answers validation, 404 and authorize requests (the suite's first tier).
up-cluster-manager:
	$(COMPOSE_BIN) -f docker/docker-compose.yml -f docker/docker-compose.cluster-manager.yml --env-file docker/.env \
		up -d --no-deps --wait continuum-cluster-manager

# Stops and removes only the cluster-manager container. It needs the overlay file to find the service, which is why
# `make down` (main compose file only) does not touch it. Nothing else is stopped, and the database it used is left
# alone: its workbench records stay in Postgres until `make down` removes the volumes.
down-cluster-manager:
	$(COMPOSE_BIN) -f docker/docker-compose.yml -f docker/docker-compose.cluster-manager.yml --env-file docker/.env \
		rm --stop --force continuum-cluster-manager

# Skips itself (and says so) when the cluster-manager is not reachable. Add CLUSTER_MANAGER_K8S=true to also run the
# lifecycle tier, which creates real pods and needs the cluster-manager to reach a cluster.
cluster-manager:
	./run.sh suites/api/cluster-manager.js

# Load tests REFUSE to run without ALLOW_LOAD=true, and against any host not in LOAD_ALLOWED_HOSTS (default: localhost
# and 127.0.0.1). A run creates workflows, object-store files and database rows that cannot be deleted through the API.
#   ALLOW_LOAD=true make load PROFILE=throughput     # throughput | stress | spike | soak
#   ALLOW_LOAD=true make noisy
load:
	./run.sh load

noisy:
	./run.sh noisy

# Browser suites under suites/ui/ (Puppeteer, plain Node), one after another; every suite runs and the target fails if any
# failed. A full run takes about 44 minutes. These targets never start or change the docker-compose stack: bring it up first with
# `make up` plus the compose workbench and nginx (`docker compose -f docker/docker-compose.yml --env-file docker/.env up -d
# continuum-workbench nginx`, image built from the changes under test). They test the compose nginx at WORKBENCH_URL=http://127.0.0.1:3002
# (it already forwards /api-server, /credentials-manager and the /mqtt WebSocket, so no extra proxy is needed) and stop at once when it is
# not reachable. Any other WORKBENCH_URL (a workbench or proxy on the host) is refused unless ALLOW_HOST_WORKBENCH=true; such a workbench
# also needs WORKBENCH_WORKSPACE_ROOT=<absolute path of docker/example-workflows>. The suites write their temporary workflows to
# docker/example-workflows/.ui-test-tmp, which the compose workbench mounts.
# Other env: SHOT_DIR (screenshots), PUPPETEER_PATH. Node must be on PATH. ONLY=<scenario>[,<scenario>] selects scenarios of ONE suite,
# so it is refused here; use `ONLY=<scenario> node suites/ui/<suite>.mjs`. The suites do not need `make test-workflows`.
UI_SUITES = loops loops-dialog canvas-theia-theme schedule-groups node-docs terminate-status partial-run-status partial-run-editor node-availability
UI_ENV = WORKBENCH_URL=$${WORKBENCH_URL:-http://127.0.0.1:3002} PASSTHROUGH=$${PASSTHROUGH:-1}
UI_GUARD = case "$${WORKBENCH_URL:-http://127.0.0.1:3002}" in http://127.0.0.1:3002|http://localhost:3002) ;; *) \
	[ "$$ALLOW_HOST_WORKBENCH" = true ] || { echo "WORKBENCH_URL=$$WORKBENCH_URL is not the compose nginx (http://127.0.0.1:3002); set ALLOW_HOST_WORKBENCH=true to test a host workbench" >&2; exit 2; };; esac; \
	curl -fsS -o /dev/null "$${WORKBENCH_URL:-http://127.0.0.1:3002}" || { echo "the workbench at $${WORKBENCH_URL:-http://127.0.0.1:3002} is not reachable: start the compose stack (make up, then the continuum-workbench and nginx services) first" >&2; exit 2; }
ui:
	@if [ -n "$$ONLY" ]; then echo "make ui: ONLY picks scenarios of one suite; run ONLY=$$ONLY node suites/ui/<suite>.mjs instead" >&2; exit 2; fi
	@$(UI_GUARD); fail=0; for s in $(UI_SUITES); do echo "=== ui/$$s"; env $(UI_ENV) node suites/ui/$$s.mjs || fail=1; done; exit $$fail

# The Node Outputs dialog suite (suites/ui/node-outputs.mjs), against the same compose workbench. Not part of `ui`: it is a
# focused run-viewer suite run separately with `node`.
ui-node-outputs:
	@$(UI_GUARD); env $(UI_ENV) node suites/ui/node-outputs.mjs

# EVERY test, one after another, with a verdict per suite and a final table (unit, check, smoke, tenancy, all api suites, all ui suites,
# node-outputs, registry-ttl, and with ALLOW_LOAD=true the load profiles). A failing suite does not stop the run; the target fails if any
# suite failed. Logs per suite: reports/full-<timestamp>/ (git-ignored). It starts nothing: bring the stack and the compose workbench and
# nginx up first. ONLY=api/loops,ui/loops or SKIP_SUITES=registry-ttl select suites (see the header of scripts/full.sh). Takes well over an hour.
full:
	./scripts/full.sh

# The same full run inside a container that has every tool (k6, node, puppeteer + chromium, docker + compose, aws, jq, make): only
# docker is needed on the host. It starts the stack services (with the workbench, nginx and the cluster-manager) itself and mounts the repo
# at the same absolute path, because the container drives the host's docker daemon. Same env as `make full` (ONLY, SKIP_SUITES, ALLOW_LOAD,
# LOAD_PROFILES). `make shell-docker` opens a shell in it; `make shell-docker CMD="make smoke"` runs one command.
TOOLS_COMPOSE = SYSTEM_TESTS_DIR=$(CURDIR) $(COMPOSE_BIN) -f docker/docker-compose.yml -f docker/docker-compose.cluster-manager.yml \
	-f docker/docker-compose.system-tests.yml --env-file docker/.env
build-docker:
	$(TOOLS_COMPOSE) build system-tests

full-docker: test-workflows
	$(TOOLS_COMPOSE) run --rm system-tests ./scripts/full.sh

shell-docker: test-workflows
	$(TOOLS_COMPOSE) run --rm system-tests $(or $(CMD),bash)

# Pure-JS unit tests for lib/ and suites/ui/ helpers, and a syntax check of every k6 script and browser suite. Needs only node, not k6 or Docker.
test:
	npm test

check:
	npm run check
