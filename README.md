# continuum-system-tests

System, multi-tenant and load tests for [Project Continuum](https://github.com/projectcontinuum-org), written for [Grafana k6](https://k6.io). The tests are black-box: they call the platform's REST APIs on a running stack and never import platform code.

> **Status:** early. `smoke`, `tenancy/isolation` and six API suites exist, and all pass against the docker-compose stack. Browser (Puppeteer) suites cover the workbench canvas and run viewer; see [Browser (UI) suites](#browser-ui-suites). The gateway and knime-scheduler suites, the load profiles and the per-feature tests are planned (see [Roadmap](#roadmap)).

## What is tested

| Suite | What it checks | Fails the run when |
|---|---|---|
| `suites/smoke.js` | api-server and credentials-server health, the feature-base nodes are registered, one workflow runs to `FINISHED`, a credential create/read/delete round trip | any check fails |
| `suites/tenancy/isolation.js` | tenant B cannot read or act on tenant A's workflow runs, node output, credentials or schedules, and A can still read their own output | any isolation check fails (`isolation_violations` must be 0) |
| `suites/api/workflow.js` | start, status, list, count (with `GROUP BY`), tree, active, cancel and terminate (running, finished and unknown ids), query-injection rejection, the workflow format `version` (a missing version is 400; a version that is not a JSON integer — `1.9`, `1.0`, `1e0`, `"1"`, `true`, `null`, `[]`, `{}`, `2147483648` — is 400 on start and on validate with a detail that says it must be an integer; a version below the supported minimum, above the maximum, zero or negative is 400 on start and `valid:false` on validate; every version in the supported range, today 1, validates) | any check fails |
| `suites/api/runs.js` | run list and paging, RSQL filter, get by id (the record has no `runId`), count, distinct workflows | any check fails |
| `suites/api/schedules.js` | create, get, list, filter, pause, unpause, trigger, delete, validation, ownership; the schedule keeps a plain label as `name` and the real workflow path as its workflow name (no `.schedule`); the triggered run carries that path as `workflowUri` and the schedule's id as `scheduleId`, finishes, and its outputs are stored under its `workflowId` and read by it; the run-list `scheduleId` filters (`=="<id>"`, `=isnotnull=true`, `=isnull=true`, `==null` is 400) select the right runs, page one run at a time, and a schedule named like its workflow keeps its own `scheduleId`; after the schedule is deleted its runs fall into `=isnull=true` | any check fails |
| `suites/api/node-explorer.js` | palette tree, search, documentation, task-queue lookup; the exact definition of one node (`GET /nodes/{nodeId}`: the complete registered data with its ports and settings schemas, equal to the search's node info, a node built from it is not reported as different by workflow validation while a copy with an extra port or a changed schema is, the same for every tenant, 404 problem+json for an unknown id, matched exactly); the batch availability check (`POST /nodes/availability`: `LIVE` / `EXPIRED` / `UNKNOWN` per id, duplicates answered once in first-asked order, an empty list is an empty answer, 500 ids ok and 501 are 400, a blank or over-long id and a body that is not a request are 400). The expired-node checks use the synthetic node that `make registry-ttl` stores; on a stack that never ran it they are skipped with a `SKIP` warning, and a probe still inside its time to live is waited out | any check fails |
| `suites/api/node-registry-ttl.js` | node registry expiry, in five phases run by `make registry-ttl` (see [below](#node-registry-expiry-optional)): the feature-base nodes and the Loop stay listed for more than three TTLs; after the worker is stopped its nodes and their categories leave the palette and search while task-queue lookup, documentation and a workflow start still work; they come back when it is started; a registration without a TTL is stored but not listed | any check fails. Not part of `make api`: it stops a worker. |
| `suites/api/protobuf-runtime.js` | the platform's single protobuf line at runtime, run by `make protobuf-runtime` (see [below](#protobuf-runtime-check)): a worker-served workflow reaches `FINISHED` with stored node outputs (activities, progress signals, Parquet I/O), a running workflow is cancelled and reaches a terminal status. The `getWorkflowSnapshot` query is not reachable through the API and is not tested here (the Temporal test-environment unit test `ContinuumWorkflowTest` in continuum-platform-core covers it) | any check fails. Not part of `make api`: the container-log scan after it is its own step. |
| `suites/api/data.js` | node output addressed by the run's workflow id (every stored reference starts with `{remote}<workflowId>/`), paging, the CONTNM-161 paging and id validation, hostile and colon workflow ids, ownership (another tenant and an unknown id get the same 404), and the node id rule `^[A-Za-z0-9_]{1,64}$`: a node key `../escape`, `a\u0001b` or `a\u0000b` is 400 problem+json at start with no run stored; a NUL (`\u0000`) anywhere in the body (node key, node property value, workflow name, edge id) is 400 "Invalid request body" with a JSON `pointer` and no NUL echoed back; a schedule whose workflow has node key `node-2` (or a NUL) is 400 and no schedule is stored; validate reports `valid:false` for `node-2` and `valid:true` for `node_2`; a start body sent as `charset=ISO-8859-1` (raw `é` byte) with an escaped NUL is 400 with the pointer, a valid Latin-1 body is accepted and stored decoded, an unknown charset name on a JSON media type (also `application/json;charset=klingon`) and an undecodable windows-1252 byte are 400 "Invalid request body" (no pointer), `text/plain` stays 415 (also `text/plain;charset=klingon`); a malformed JSON body on start and validate is 400 "Bad Request" with one `errors` entry, `warnings: []` and no body content echoed | any check fails |
| `suites/api/forwarded-prefix.js` | gateway behaviour (the suite sends `X-Forwarded-Prefix` itself): the `/` redirect of api-server (Swagger UI) and credentials-server (`/ui/`) keeps the external prefix and adds none without the header; the ProblemDetail of an unknown-node 404 has `instance` = the request path | any check fails |
| `suites/api/node-run-folders.js` | one storage folder per worker attempt: every stored reference of a run is `{remote}<workflowId>/<nodeId>/<executionFolder>/output.<port>.parquet` with the folder named `<yyyyMMdd>T<HHmmssSSS>Z-<uuid v4>` (UTC, no `:`), different per node, shared by the ports of one node; the owner reads each output through the unchanged `/api/v1/data` URL and another tenant gets 404; a loop member run in 3 iterations has a folder and is readable; a Kotlin Script node that fails on attempt 1 and succeeds on attempt 2 saw two different folders and the reference names attempt 2's (skipped when Kotlin Script is not registered); a Kotlin Script whose script ends in a declaration (no value) finishes the run and stores an empty `script_result` cell. Logs `FOLDERS <label> <workflowId>`; list the folders with `aws --endpoint-url http://127.0.0.1:39000 s3 ls --recursive s3://continuum-worker-storage/workflow-data/<workflowId>/` (local compose MinIO, minioadmin/minioadmin) | any check fails |
| `suites/api/credentials.js` | credential types and credentials CRUD, validation, per-tenant namespaces; a NUL in a data key, the description, a secret value (create, also as a Latin-1 body), an update description or a type schema is 400 "Invalid request body" with a `pointer`, nothing stored and no value or NUL echoed; a valid Latin-1 credential is created, read back decoded and deleted; an unknown charset name on a JSON media type (also `application/json;charset=klingon`) is 400, `text/plain` stays 415 (also `text/plain;charset=klingon`) | any check fails |
| `suites/api/workflow-partial.js` | `POST /api/v1/workflow/partial`. `setup()` makes nine caches by full runs: the fixture chain, the chain with a second branch, a star (two nodes after the two ports of node 6), a diamond (a Column Join with two providers, then a Text Normalizer; skipped with a `SKIP` warning when the worker does not serve those two nodes), two splitters that feed two Column Joins (same skip), a one-iteration Loop, a Loop with two members, two Loops in a row, and a splitter that feeds a Loop member and a plain node (same skip as the joins). The suite proves reuse from stored references: reused outputs retain the producer's path, while executed nodes are stored under the partial run id; partial outputs can be read through the partial-run id (both runs must belong to the caller), including reused and unrelated cached outputs, and other tenants receive the same 404 for missing/foreign producer references. A run that executed ancestors (an empty cache, a partial cache, a cached node that lacks the port that is read) is `FINISHED` with those ancestors `SUCCESS`, stored under its own id and readable, and the tables equal those of the full run. It checks `NOT_REQUESTED`, run completion/progress, same-owner behavior and run records typed `IPartialWorkflow` (a full run is `IContinuumWorkflow`, also through the run list's `workflowType` filter; no run keeps the former name `PartialWorkflow`). Validation rejects empty/failed-only cache entries, unknown nodes, target/downstream outputs and invalid workflows before creating a run; a cached node whose direct provider is not in the cache, or has no reusable result on the port the node reads (missing, only the other port, `FAILED`), is rejected with one message per such node (chain, fork, star, diamond and loop cases); uncached ancestors are not rejected, they run in the same run, and an empty `nodeToOutputsMap` is valid for any target; a Loop the target needs runs as a whole unless every one of its members has a reusable cached output, in which case it is reused (it needs no entry of its own). A cached node whose provider runs again in the same request is rejected too, with no run created: the provider is cached without a source port that a node which has to run reads (star, twin splitters; the message names the providers, sorted), or it is part of a Loop the target needs that is not reused (the message names the Loop). The accepted counterparts finish with the right per-node statuses: a Loop the target does not need, a Loop reused because every member is cached (`SUCCESS`, no iteration), a Loop that runs with its cached member replaced, two Loops in a row (both reused, only the first reused, neither reused), and a Loop member whose splitter runs again for another port. It also checks malformed/foreign cached locations and output values, exact problem responses, flow variables, cancellation/termination, and that rejected requests create no row. Needs a platform build with the endpoint and a feature-base worker plus the built-in Loop. |
| `suites/api/loops.js` | the built-in Loop: registry entry (task queue `$builtin`, `Flow Control`, schema, docs), loop settings, structure and CEL condition on validate / start / schedule, the MCP workflow tools with `parent`, and live loop runs (stop after 1, 2 or 3 iterations, limits, `check: before`, missing variable, non-boolean results, member failure in iteration 1 or 2, nested loops, carried variables and the node after the loop, empty and nothing-to-run loops, the condition time budget (a macro repeating a call, and one function call of about a second), another tenant's slow conditions delaying but never failing a cheap loop, progress, structured `iterationCount` / effective `maxIterations` in active and terminal run snapshots, nested count reset, forged request values overwritten, failed runs recorded `FAILED`, and owner/other-tenant reads of stored snapshots; the stored outputs of a loop run lie under its workflow id and are readable) | any check fails. Needs the loop runtime-data fields in the API, orchestration service and message bridge |
| `suites/api/cluster-manager.js` | workbench API: input validation (CONTNM-161), 404s, authorize, tenant scoping; with a cluster, the full create / suspend / resume / update / delete lifecycle | any check fails. Skips when the service is not reachable. |

The isolation suite covers `/cancel`, `/terminate`, `/workflow-runs` (list, by id, distinct workflows), `/api/v1/data/...`, credentials and schedules.

The browser suites under `suites/ui/` are listed in [Browser (UI) suites](#browser-ui-suites).

### Run everything (`make full`)

`make full` runs every suite of this repo one after another and prints a verdict table at the end:

```bash
make up   # and the compose workbench and nginx: docker compose -f docker/docker-compose.yml --env-file docker/.env up -d continuum-workbench nginx
make full
```

Order: `unit` (`npm test`), `check`, `smoke`, `tenancy`, `api/*` (workflow, workflow-partial, runs, schedules, node-explorer, data, node-run-folders, credentials, loops, forwarded-prefix, cluster-manager), `ui/*` (loops, loops-dialog, canvas-theia-theme, node-outputs), `registry-ttl` (stops the feature-base worker for a few minutes and restores it; needs images with the node registry expiry), `protobuf-runtime` (a finished and a cancelled run, then the container-log scan), and, only with `ALLOW_LOAD=true`, `load/throughput`, `load/stress`, `load/spike`, `load/soak` (`LOAD_PROFILES` to choose) and `load/noisy`. Without `ALLOW_LOAD=true` the load suites are listed as `SKIP` with the reason.

- **Verdict per suite:** `PASS` (exit 0), `FAIL` (non-zero exit) or `SKIP` (the suite skipped itself, for example the cluster-manager suite when the service is not reachable, or it was not selected). A failing suite never stops the run; the exit code is 1 when any suite failed. The full output of every suite is in `reports/full-<timestamp>/<suite>.log` (git-ignored, `FULL_LOG_DIR` to change it).
- **It starts nothing.** It checks that the api-server (and the workbench, for the ui suites) answer and stops with a message otherwise. Like `make ui`, it refuses a `WORKBENCH_URL` other than the compose nginx unless `ALLOW_HOST_WORKBENCH=true`.
- **Select suites:** `ONLY=api/loops,ui/loops make full` runs just those (`ONLY` selects suites here and is not passed on to them; `ONLY=<scenario>` for one suite is for `node suites/ui/<suite>.mjs`), `SKIP_SUITES=registry-ttl,ui/canvas-theia-theme make full` leaves some out. A complete run takes well over an hour (the ui suites alone about 51 minutes plus node-outputs, `registry-ttl` about 8 minutes).

### Run everything in a container (`make full-docker`)

Only Docker is needed on the host. `docker/docker-compose.system-tests.yml` adds a `system-tests` container (image built from `docker/system-tests/Dockerfile`) with every tool the full run uses: k6, Node, Puppeteer with Chromium, the docker CLI with compose (registry-ttl and the theme suite drive containers through the host's docker socket), the aws CLI, make, jq, curl and socat.

```bash
make full-docker                                   # builds the image, starts the stack (workbench, nginx, cluster-manager included), runs scripts/full.sh
ONLY=api/loops,ui/loops make full-docker           # same env as `make full` (ONLY, SKIP_SUITES, ALLOW_LOAD, LOAD_PROFILES)
make shell-docker                                  # a shell in the tool container; CMD="make smoke" runs one command
```

The repository is mounted at the same absolute path as on the host (the container talks to the host's docker daemon, so the compose files' relative bind mounts must resolve to real host paths), and `127.0.0.1:8080/8082/8083/3002/31884/39000` inside the container are forwarded to the stack, so the default URLs and the localhost guards of the suites work unchanged. Reports and screenshots land in this folder. The stack keeps running afterwards; `make down` removes it.

### Cluster-manager suite (optional)

The cluster-manager (per-user workbench pods) is not part of `make up`. It has two tiers:

```bash
make up-cluster-manager      # starts it next to the running stack, on :8082
make cluster-manager         # tier 1
CLUSTER_MANAGER_K8S=true make cluster-manager   # tier 1 + tier 2
make down-cluster-manager    # stops and removes only the cluster-manager container
```

`make down` does not touch the cluster-manager (it only knows the main compose file), so use `make down-cluster-manager`
for it. It leaves the rest of the stack and the database alone; workbench records stay in Postgres until `make down`
removes the volumes. If it was run with `CLUSTER_MANAGER_K8S=true`, the suite already deleted its own workbench.

- **Tier 1 (default).** Needs only the cluster-manager and Postgres. It checks input validation, 404s, `authorize`, `variants`, `tags` and tenant scoping. Every request is one the service rejects *before* it touches Kubernetes, so nothing is ever created. Without a cluster, anything that does reach Kubernetes answers 500, so tier 1 sends none of those.
- **Tier 2 (`CLUSTER_MANAGER_K8S=true`).** Creates, waits for, updates, suspends, resumes and deletes **real workbench pods**, so the cluster-manager must be able to reach a cluster (set `KUBERNETES_MASTER_URL` for the container, with the credentials your cluster needs). It creates at most one workbench per run, with small resource requests, and always deletes it, even if a check fails. A cold node pulls a multi-GB image, so the ready timeout defaults to 300 s (`CLUSTER_READY_TIMEOUT_SEC`).
- If the service is not reachable the suite prints `SKIPPED` and exits 0.

| Variable | Default | Meaning |
|---|---|---|
| `CLUSTER_MANAGER_URL` | `http://localhost:8082` | cluster-manager base URL |
| `CLUSTER_MANAGER_K8S` | `false` | run tier 2 |
| `CLUSTER_MANAGER_IMAGE_ALLOWLIST` | `true` | the cluster-manager only accepts images from its own repository (its default). Set `false` if it runs with `WORKBENCH_ALLOWED_IMAGE_PREFIXES` empty. |
| `CLUSTER_MANAGER_OVERLAYS` | `false` | the cluster-manager runs with `OVERLAY_ENABLED=true`, so an unknown variant name is rejected |
| `CLUSTER_READY_TIMEOUT_SEC` | `300` | how long to wait for a pod to become ready |

### Node registry expiry (optional)

Every node a worker (or the orchestration service, for the Loop) announces carries a time to live. The message bridge stores when the announcement expires and the api-server lists a node in the palette and in search only while that time is in the future. A worker repeats its announcement every interval (default 60 s, TTL 180 s), so a stopped worker's nodes disappear by themselves and return when it is back. Looking a node up by id (task-queue lookup, documentation, starting a workflow) does not depend on it.

`make registry-ttl` checks this against the running stack. It is **not** part of `make api`: it recreates three services, stops the feature-base worker for a few minutes and publishes one synthetic node registration, so the palette is empty meanwhile. It refuses a target that is not localhost.

```bash
make up                 # first: a running stack on images that have the expiry (see below)
make registry-ttl       # about 8 minutes
```

What `scripts/registry-ttl.sh` does, in order (the k6 suite `suites/api/node-registry-ttl.js` runs one `PHASE` per call):

1. Recreates `continuum-message-bridge`, `continuum-orchestration-service` and `continuum-feature-base` with `docker/docker-compose.registry-ttl.yml`: a 5 s heartbeat and a 15 s time to live (the bridge's minimum time to live is lowered from 30 s to 5 s, otherwise it would raise the 15 s).
2. `renewal`: watches the palette for more than three TTLs; every feature-base node, their categories and the Loop (`Flow Control`) must be listed in every reading, in `children` and in `search`. Writes a baseline (task queues and a digest of every node's documentation) to a temporary file.
3. Stops `continuum-feature-base`. `hidden`: its nodes leave `children` and `search` within TTL + margin and stay hidden, the categories that held only them go, the Loop stays; task-queue lookup, documentation and a workflow start still work for the hidden nodes and answer as in the baseline (the started run is terminated in a `finally`).
4. Starts the worker again. `returned`: the nodes and categories are listed again, under the same categories, and every answer equals the baseline: nothing was deleted.
5. Publishes a registration **without** a TTL (the previous schema, what a worker on an older SDK sends) for a synthetic node (`org.projectcontinuum.systest.RegistryTtlProbeNode`) with `kafka-avro-console-producer` inside the `schema-registry` container. `legacy`: it is stored (task queue and documentation resolve) but never listed.
6. Publishes the same node **with** a TTL (30 s). `legacy-ttl`: it is listed, and hidden again once the TTL has passed.

An exit trap always starts the feature-base worker again and recreates the three services without the overlay (`KEEP_OVERLAY=true` leaves them on the short timing). It never runs `down` or removes a volume. The synthetic node stays in the registry (nothing is deleted by design) but is hidden after its TTL.

**Images.** The compose file pins `projectcontinuum/continuum-feature-base` and `…-cheminformatics` to published versions that were built before the expiry existed; those workers send no time to live, so their nodes are *never listed* on the new platform. Run this suite (and the others, for the nodes to appear in the palette) on locally built images: in `continuum-platform-core` run `./gradlew publishToMavenLocal` and build and retag `projectcontinuum/continuum-api-server`, `…-orchestration-service` and `…-message-bridge` as `:0.0.23`, then build the feature-base image against the local starter and point the compose service at it. `suites/api/node-explorer.js`, `loops.js`, `workflow.js` and the others need those nodes listed as well.

| Variable | Default | Meaning |
|---|---|---|
| `REGISTRY_INTERVAL_SEC` | `5` | heartbeat of the overlay; keep equal to the overlay |
| `REGISTRY_TTL_SEC` | `15` | time to live of the overlay; must be greater than the interval |
| `REGISTRY_MARGIN_SEC` | `10` | allowance on top of the TTL for polling and the bridge |
| `REGISTRY_WORKER_START_SEC` | `90` | allowance for the feature-base worker to start before its nodes must be back |
| `REGISTRY_BASELINE_TIMEOUT_SEC` | `150` | how long the renewal phase waits for the recreated services to announce their nodes |
| `REGISTRY_PROBE_TTL_SEC` | `30` | time to live of the synthetic registration; at least the bridge minimum (5 s in the overlay) |
| `PHASE`, `REGISTRY_STATE_FILE` | – | set by the script: the phase, and the file the renewal phase writes and the later phases read |

Run one phase by hand with `PHASE=<phase> REGISTRY_STATE_FILE=<file> ./run.sh suites/api/node-registry-ttl.js`; `hidden` and `returned` need the file the `renewal` phase wrote.

### Protobuf runtime check

`make protobuf-runtime` runs `suites/api/protobuf-runtime.js` against the running stack and then `scripts/protobuf-logscan.sh`, which reads the logs (since the suite started) of `continuum-api-server`, `continuum-orchestration-service`, `continuum-message-bridge`, `continuum-credentials-server` and every worker container (a name containing `worker` or starting with `continuum-feature-`) and fails when a line names `NoSuchMethodError`, `NoClassDefFoundError`, `InvalidProtocolBufferException`, `UnsupportedProtocolBufferVersion`, `RuntimeVersion` or `LinkageError`. The scan only reads (`docker ps`, `docker logs`); it starts, stops and changes nothing, and fails when one of the four platform containers is not running. The decision rules live in `lib/protobufscan.js` (unit-tested in `test/protobuf.test.js`); the shell and `scripts/protobuf-logscan.mjs` only collect logs and print the verdict. The suite header explains why the workflow-snapshot query is not covered here. Run the scan alone with `scripts/protobuf-logscan.sh [since]` (a timestamp or a duration such as `30m`, default `1h`). `make full` runs the target as `protobuf-runtime`.

### Known gaps

Behaviour that is wrong today is reported, not failed. The suite asserts the status code it *should* return; while the platform still answers something else, it logs a `KNOWN GAP` warning and counts it in the `known_gaps` metric (tagged `gap:<name>`). When the platform is fixed the warning disappears, and the call can become a normal check. The platform 0.0.23 fixes turned every earlier one into a normal check (a malformed RSQL `filter` is 400, `/api/v1/data` for an unstored port or node is 404, a credential or workbench create with a missing field or a non-JSON body is 400, a partial workbench `resources` object is accepted and validated, reading a suspended workbench keeps it `SUSPENDED`, and a run with a failed node or loop is recorded `FAILED`, not `FINISHED`). When a new `knownGap()` call goes in, list it here as a table (`| Where | Today | Want |`); remove the row when that call becomes a `check()`.

None open. (The NUL node key at start, a 500 before platform 0.0.23, is now a normal check in `suites/api/data.js`.)

## Requirements

- [k6](https://grafana.com/docs/k6/latest/set-up/install-k6/) (macOS: `brew install k6`)
- Docker with Compose, and roughly 6-8 GB of free RAM for the stack
- Node 20+ (for the unit tests of the helper code and the browser suites)
- For the browser suites only: [Puppeteer](https://pptr.dev/) (`PUPPETEER_PATH`, see below) and a workbench serving the build under test

## Quick start

```bash
make pull       # optional: download the images first, or re-download after a failed pull
make up         # start the stack (infra, platform services, the feature-base worker)
make smoke      # about a minute
make tenancy    # tenant isolation
make api        # the API suites: workflow, workflow-partial, runs, schedules, node-explorer, data, node-run-folders, credentials, loops, forwarded-prefix
make protobuf-runtime  # a finished and a cancelled run, then a read-only protobuf/linkage error scan of the container logs
make registry-ttl  # node registry expiry; stops a worker for a while, needs images with the expiry (see "Node registry expiry")
make full       # EVERY test one after another (unit, smoke, tenancy, all api and ui suites, node-outputs, registry-ttl; load with ALLOW_LOAD=true) and a verdict per suite; see "Run everything"
make ui         # all browser suites against the compose workbench + nginx on :3002 (start them yourself first; nothing is started for you)
make ui-node-outputs   # the Node Outputs dialog suite, same target (needs docker and the aws CLI)
make down       # stop the stack and delete its volumes
```

`make up` waits for the services to be healthy. The first start pulls a lot of images and can take several minutes.

### The stack

`docker/docker-compose.yml` is a copy of the compose file in `continuum-feature-template/docker/`, with one change: the four platform images use one variable.

```bash
CONTINUUM_PLATFORM_VERSION=0.0.24 make up   # default: 0.0.23
```

It pins `continuum-api-server`, `-orchestration-service`, `-message-bridge` and `-credentials-server`. The workbench and the feature workers have their own versions and are not affected.

`docker/.env` holds the Postgres and Temporal image versions. It is a copy of `continuum-feature-template/docker/.env`; re-copy it when the template changes. Keep secrets out of it: it is not git-ignored.

Set `CONTINUUM_PLATFORM_VERSION` before every `make` command that touches the stack. If it is missing, Compose recreates the containers on the default version.

To re-sync with the template, copy its compose file over `docker/docker-compose.yml` and re-apply the four `${CONTINUUM_PLATFORM_VERSION:-0.0.23}` image tags.

## Running against another environment

Everything is configured by environment variables, so the same suites run against compose, a port-forward or a cluster.

| Variable | Default | Meaning |
|---|---|---|
| `API_SERVER_URL` | `http://localhost:8080` | api-server base URL (some run configs use 8081) |
| `CREDENTIALS_URL` | `http://localhost:8083` | credentials-server base URL |
| `AUTH_MODE` | `header` | `header` sends only `x-continuum-user-id`; `bearer` also sends a token per tenant |
| `TENANT_TOKENS` | `{}` | JSON map `{"<tenant id>": "<token>"}`, used when `AUTH_MODE=bearer` |
| `WORKFLOW_TIMEOUT_SEC` | `120` | how long to wait for a workflow to reach a final status |
| `LOOP_REGISTRATION_TIMEOUT_SEC` | `150` | how long `suites/api/loops.js` waits for the orchestration service to register the built-in Loop |
| `RUN_ID` | generated | makes tenant ids and workflow names unique per run |

```bash
API_SERVER_URL=http://localhost:8081 ./run.sh smoke
./run.sh tenancy --summary-export summary.json   # extra arguments go to k6
./run.sh suites/smoke.js                          # or any suite path
```

You can also call k6 directly: `k6 run -e API_SERVER_URL=... -e CREDENTIALS_URL=... suites/smoke.js`.

### Multi-tenancy and authentication

A tenant is only the `x-continuum-user-id` request header. The suites create tenants named `systest-<runId>-alice`, `systest-<runId>-bob` and so on, and tag every request and metric with `tenant:<id>`.

The platform trusts that header and expects an authenticating proxy in front of it in production. With `AUTH_MODE=header` the tests set the header themselves, which is right for docker-compose. To test the real proxy path, use `AUTH_MODE=bearer` with a token per tenant.

### Test data

Workflow runs cannot be deleted through the API. Everything a run creates is named with the `systest-<runId>` or `/systest/<runId>/` prefix, so you can find it afterwards. `make down` removes it along with the stack. Against a shared environment you have to clean up by that prefix.

## Layout

```
docker/        compose file and config for the stack under test; docker-compose.system-tests.yml + system-tests/ build the tool container (`make full-docker`)
lib/           helpers shared by the suites
  config.js      env-driven configuration
  tenant.js      requests as a tenant (header, tags)
  workflows.js   start a workflow, poll until it finishes, isolation assertions
  capabilities.js  check which node classes are registered
  metrics.js     custom k6 metrics
  util.js        pure helpers with no k6 imports (unit-tested)
  loopmodel.js   pure helpers for loop workflows, run records and MCP answers (unit-tested)
  loopscenarios.js  pure builders of the multi-iteration loop workflows, steered by default flow variables, and of the partial-run loop workflows (two members, two loops in a row) (unit-tested)
  registry.js    pure helpers of the node-registry expiry suite: palette snapshot, polling, timing, summary text (unit-tested)
  registryprobe.js  pure builder of the synthetic registration (both schema versions) the script publishes (unit-tested)
  nodedefinition.js pure helpers of the node definition and availability checks in suites/api/node-explorer.js (unit-tested)
  registryapi.js k6 reads of that suite (children, search, task queues, documentation, workflow start)
scripts/       registry-ttl.sh (`make registry-ttl`) and registry-probe.mjs (its message builder); protobuf-logscan.sh / .mjs (`make protobuf-runtime`, read-only log scan)
suites/        k6 scripts
suites/ui/     Puppeteer browser suites for the workbench (see "Browser (UI) suites")
fixtures/      workflow models posted to the api-server; test-workflows/ holds the tracked .cwf files (test.cwf is read by the UI suites by path; `make test-workflows`, also run by `make up`, copies them into the git-ignored docker/example-workflows/ that the workbench container mounts, for opening by hand)
test/          node unit tests for lib/util.js, lib/registry.js, lib/registryprobe.js, lib/nodedefinition.js and the pure UI-suite helpers (suites/ui/only.mjs, browser-errors.mjs)
```

The workflow fixture is `AnomalyDetector.cwf` from the template repo (`CreateTable`, `AnomalyDetectorZScore`, `ConditionalSplitter`). It needs only the feature-base worker and no network access. `suites/api/loops.js` builds its loop workflows in code from the same three node types, plus the feature-base Kotlin Script node for the two flow-variable name scenarios (skipped with a `SKIP` warning when it is not registered). Every node id in a suite must follow the platform's node id rule `^[A-Za-z0-9_]{1,64}$` (0.0.23 and later answer 400 at start otherwise); `test/loopscenarios.test.js` checks this for every loop scenario.

### Loop suite: what it can and cannot run

No feature-base node sets a flow variable of your choosing, so the live loop runs steer the condition with the default variables every worker exports for each node run (`<nodeType>_<nodeId>.executionStatus`, `.startTimestamp`, `.endTimestamp`, `.durationMs`, `.inputCount`, `.outputCount`; for example `conditionalSplitterNode_split.executionStatus` is `"SUCCESS"` after every iteration).

- Constant values cover: a condition that turns false after one iteration, both limit policies, `check: before`, a missing variable (and `||` absorbing it), `"s" == 1` false and `"s" > 1` an evaluation error, int against a double literal, non-boolean results under both `onNonBooleanResult` values, a failing member and nested loops.
- Values that change between iterations come from timestamps (`lib/loopscenarios.js`). Inside one iteration a node starts after the node it reads from ended, so "x started at or after the entry member `score` ended" means x ran in this iteration; a member's variables stay carried until it runs again. A nested `check: before` loop "until x has run" runs x exactly once. Chaining such gates gives a loop that runs exactly 3 iterations, a `check: before` loop that runs 2, a member that fails only in iteration 2, a non-boolean result only in iteration 2, the carried value overriding an outside value of the same name, and a later member winning a name clash. The last two need two nodes that set the same variable name: two Kotlin Script nodes run `flow.set("sharedName", "<value>")`, each with its own value. (They used to be two table nodes `src-x` / `src_x` and `c-1` / `c_1`, whose default-variable prefixes were the same after `-` became `_`; the node id rule no longer allows `-`, and a valid id is never changed by the prefix rule, so default variable names can no longer clash.) An observer loop after the 3-iteration loop checks that the node after the loop inherits the last iteration's carried variables.
- The condition time budget is driven by conditions that read no variable. One repeats a call in a macro; the other spends about a second in one `sets.intersects` call over two lists of 10,000-element lists built with `cel.bind` doublings (`oneLongCallCondition`). The real-world shape, `sets.equivalent(vars["a"], vars["b"])` over two large list variables, needs a node that sets list variables, which feature-base does not have.
- The orchestrator evaluates conditions on 4 threads shared by every run and tenant, and an abandoned one-call evaluation keeps its thread until the call returns. The suite's second tenant starts 4 loops with `THREAD_HOLDING_CONDITION` (one call of about 9 s), which fail with the 200 ms budget text. A cheap loop of the first tenant started right after them must still end `WARNING` at its limit and its run `FINISHED`: its check finds no free thread, nothing is recorded, and Temporal retries the workflow task, so it finishes about 10 to 20 s later. A loop's `$error` never names busy threads. Expect this section to add about 20 s to the suite.
- Terminate (`terminateChecks`, the last section, about 1 minute): a healthy loop run of 200 cheap iterations is terminated while it iterates and its record must show `RUNNING` then `TERMINATED` only, with the loop still `BUSY` (the run's own handler wrote it). Then one run with more parallel loops with very slow conditions than there are evaluation threads (5 x `ONE_LONG_CALL_CONDITION`, `check: before`) starves itself (a documented platform limit: it keeps retrying its workflow task and handles no signal, so it would stay `RUNNING` and hold every tenant's evaluation threads). It is terminated by the suite: another tenant gets 404, the owner 204, and the record must reach `TERMINATED` about 5 s later (the api-server writes it after Temporal's hard stop), leave the `status==RUNNING` list and stay `TERMINATED`. The run is stopped in a `finally`, whatever fails. Not in the suite: cancel of a stuck run (the record may stay `RUNNING`, or become `CANCELLED` after a retry attempt, so no stable assertion exists) and a terminate that races a run's own end (it can not be timed reliably over HTTP).
- Exact per-member run counts (for example 6 inner runs for nested 2 x 3 loops) are not visible over HTTP: the run record keeps only the last iteration. They show in the Temporal history (`temporal workflow show`).

## Browser (UI) suites

Puppeteer scenarios that drive the real workbench in headless Chromium, in `suites/ui/` (plain Node ESM, not k6). They are not part of `make api`, `make smoke` or `make tenancy`. A full `make ui` takes about 62 minutes (`loops` ~4, `loops-dialog` ~16, `canvas-theia-theme` ~15, `schedule-groups` ~5, `node-docs` ~1, `terminate-status` ~12, `partial-run-status` ~4, `partial-run-editor` ~25, `node-availability` ~14).

| Suite | What it checks |
|---|---|
| `loops.mjs` | Loop canvas membership, live Loop resizing, visible resize controls, exact real-mouse drop positions in every direction and over another node, cycle refusal across the loop boundary, collapse and expand, delete choices, the CEL-only badge. Edits are saved through the workbench before the `.cwf` is read back. |
| `loops-dialog.mjs` | The Loop condition dialog (CEL and builder, validation, shapes), real mouse input (click, drag, double click), drag-out, collapse toggle, wire painting and resize grab areas, nested-loop design, dark/light builder, and real iterating runs in the run viewer (live structured iteration-count changes, terminal and stored-run count presentation, last-iteration member status, history gauge, collapsed loop). |
| `canvas-theia-theme.mjs` | The workflow canvas, nodes, loops, run viewer and dialogs follow the active Theia colour theme: live switching across six themes, nested-loop tints and contrast, run states from real runs, the CEL error border, independence from the OS colour scheme. |
| `node-outputs.mjs` | The run viewer's Node Outputs dialog reads a node's table by the run's workflow id (`/api-server/api/v1/data/<workflowId>/nodes/<node>/outputs/<port>`): a run started from the editor and one opened from the Workflow Runs tree show rows and page (page=1 on the same path); a scheduled run (workflow id with `:`) is opened under the group named like its schedule, sends the id as `%3A` and shows rows. Run it with `node`. About 3 minutes. |
| `schedule-groups.mjs` | Schedules without an encoded name. `create`: the Schedule dialog stores the generated label as the schedule's `name` and the file's real path as its workflow name (read back through the API, no `.schedule`, no "Stored as" text). `manage`: Manage Schedules lists only the open workflow's schedules (columns Name, Cron, Time zone, Status, Next run), and the Runs tree's right-click "Pause All Schedules" / "Resume All Schedules" touch exactly that workflow's schedules. `groups`: one workflow node with a group per schedule (captioned with its name, also for a schedule named like its workflow) plus "(manual / deleted schedules)", each with its own runs; a deleted schedule's runs move into the manual group. `paging`: 11 runs at page size 10, "Load more..." adds the 11th to that group only (the page size also pages the workflow list, so the scenario narrows the toolbar to a Custom From/To window that holds only its own workflow; it also checks the request of the next page). `workflows`: 21 workflows at page size 10 laid out as `<runId>/sub-a/wf-00..10` and `<runId>/sub-b/wf-11..20`, so the sorted pages split the folder `sub-a` (the scenario reads the API's pages to prove it); the top-level "Load more..." requests page 1, 2, ... once each and the link goes away, and after every click each folder is one row, no tree node id (`data-node-id`) appears twice, a folder that was open is still open, `sub-a` shows all 11 workflows and `sub-b` its 10, and a workflow of the last page opens its group and run; Refresh and a page-size change (20) must reload from page 0 (the next "Load more..." asks for page 1 again) and leave exactly the workflows of that page in the tree, none of the later pages' rows. `uri-colon`: finished runs of the workflow `a:b/<runId>/colon.cwf` (a colon in the first path segment; the platform keeps the name as the run's workflow URI) and of normally named workflows laid out so that two top-level folders (`a:b` and `systest`) each hold a nested folder named `<runId>` (two workflows each) and an `other-<runId>` folder: the Runs tree shows the folder `a:b` whole (with no `a` / `a:` scheme row), every folder row has an id carrying its full path (`folder:systest/<runId>`, `folder:a:b/<runId>`, read from the row's `data-node-id` / caption `id`, none shown twice), BOTH `<runId>` branches expand to their workflows and the colon and control workflows' runs (a nested folder name shared by two parents must not be mixed up), and double-clicking the colon run opens the viewer. It then right-clicks the colon workflow and runs "Open in Editor": the file is not in the workspace, so it asserts on the requested location, the new editor tab's id (`shell-tab-continuum-workflow-editor:widget:file:///a%3Ab/<runId>/colon.cwf`, never `file:///b/...`) and the file system's "no such file" page error (`open 'a:b/<runId>/colon.cwf'`, an error the scenario provokes and allows on purpose); the normally named control workflow `/systest/<runId>/colon-control.cwf` must open `file:///systest/<runId>/colon-control.cwf`. The helper `expandRunFolder` (used by the Node Outputs and loop-dialog tree scenarios) scrolls the Runs tree down when "Load more..." is not rendered yet: the tree only renders rows near the viewport and a stack that has run many suites pages past ten pages of workflows. About 5 minutes; it needs the workbench rebuilt from the schedule-grouping change. |
| `node-docs.mjs` | The Node Docs tab is titled with the node's display name. `docs-title`: the display names are read from the node registry (`GET /api/v1/node-explorer/search`, field `name`); the info icon ("View Documentation") of a Node Explorer leaf opens a bottom-panel tab labelled `Docs: <display name>` (not the class-name fragment of the id), its caption (Theia shows it as the hover tooltip of the tab) is the full node id and the documentation markdown renders; while that tab is a preview the info icon of a second node switches the same tab (label, caption, content); the preview tab's label is italic (computed `font-style`); after a double-click pins the tab (no longer a preview, label `font-style: normal`), a third node opens a second tab and the pinned one keeps its label and caption. Read-only, about 1 minute; it needs the workbench rebuilt from the docs-title change. |
| `terminate-status.mjs` | The run viewer shows the status the platform reports after Terminate instead of assuming one. The viewer's toolbar status is an icon (spinner running, power icon Terminated), read from the top-right panel of the viewer widget; the Terminate/Cancel buttons are shown only until the status is final; toasts are recorded by a MutationObserver and the toolbar by a 50 ms sampler, so times are measured from the click on the confirm dialog's OK. `live`: a healthy 200-iteration loop is terminated while it iterates (info toast "Termination requested.", no warning toast, toolbar Terminated within 10 s, record TERMINATED). `stuck`: a self-starving run (5 parallel loops with a slow condition, `lib/loopscenarios.js`) is terminated; the viewer polls `GET /workflow-runs/<id>` every 2 s, the platform's live update turns the toolbar Terminated about 5 s after the click and the reads end. `stuck-readback`, `stuck-cancel`, `again`, `refused-second`, `refused`, `unreported` run with the live channel down (the test browser makes the WebSocket to `/mqtt` fail), so only the read-back can update the toolbar: it reaches Terminated about 5 s + one poll after the click in step with the read that returns TERMINATED, and the reads stop; a confirmed Cancel 1-2 s after Terminate does not stop it; a second Terminate the platform accepts again (a TERMINATED run answers 204) hands over to a second read-back; a second Terminate refused with 404 (simulated by the test browser, `flags.failTerminate` in `lib.mjs`) leaves the first read-back running; Terminate of a run that FINISHED answers a real 404 (error toast, no read-back, record unchanged); when the record cannot be read (`flags.failRunReads`, 503) for the 30 s the viewer shows one warning toast and leaves the toolbar as it was. `grace`: a short loop is terminated near its natural end and the toolbar must match the record (inconclusive when the run ended first). `closed`: closing the viewer tab during the read-back stops the GETs. Every run is ended through the API in a finally (a stuck run holds the orchestrator's evaluation threads); about 12 minutes; it needs the workbench built with the terminate read-back. |
| `partial-run-status.mjs` | The run viewer for a partial run: a node the run left out (status NOT_REQUESTED) looks like a configured node: no status caption, icon or tooltip, no `node-status--not_requested` class, full opacity and a solid border (the run record keeps NOT_REQUESTED, which `setup` checks). The workbench has no trigger for a partial run, so `setup` starts three over REST (`POST /api/v1/workflow/partial`, with the outputs of a full seed run as cache) as tenant `systest-<runId>-ui`; the test browser sends the same tenant header, and the scenarios open the runs from the Workflow Runs tree. `branch`: label, body class, colours, dimming, no icon, no tooltip for nodes left out as unrelated, downstream and inside a Loop the target does not need; SUCCESS controls; run-level icon and tree-row icon; edge classes against the run record; Loop box drawing (a note). `outputs`: double-click on a node left out with a cached output, without one, on a reused node and on the target (what the Node Outputs dialog shows). `failmix`: the same in a failed run with FAILED / SKIPPED controls and a check that the NOT_REQUESTED checks reject a SKIPPED node. `cancelmix`: the same in a cancelled run with a CANCELLED control. `themes`: the checks in all six Theia themes and the caption contrast (WCAG, computed and measured on pixels; reported, never failed); it changes Theia's persisted colour theme and puts `Continuum (Dark)` back in a finally. Observations are written to `<SHOT_DIR>/partial-run-status.json`. Runs cannot be deleted. About 4 minutes. |
| `partial-run-editor.mjs` | Play, Stop, Reset and View outputs in the workflow editor. The Play button of a node runs the workflow up to it and reuses the earlier results; Play is enabled on every unlocked node: the editor sends only a consistent cache (a cached node's ancestors are cached; drops cascade forward) and the backend runs missing parents in the same run; Play and Reset are one toggle and Reset clears the node and everything below it; a loop in front of the target runs as a whole, and once it is fully cached the next Play reuses it (its members and result are sent); nodes outside the last run keep their result, Reset and View outputs (merged canvas); during a run nothing is shown for executing units or anything below them; an unlocked run with an unknown status clears what it may have re-run; an edited node invalidates the cache; while a run is active the editor is locked on every edit path (drag, delete, cut/paste, add, connect, collapse, node dialog) with Stop and Run/Play disabled and the lock lifts at the final status; a failed Stop keeps the lock and can be retried; a lost live channel and unreadable run record show the unlock button after the poll gives up; a platform rejection shows an error toast; a reload drops the session; the saved workflow carries no run status, progress or outputs. Needs a workbench running with the editor changes (`WORKBENCH_URL`, `PASSTHROUGH=1`; on a host-run workbench `ALLOW_HOST_WORKBENCH=true` and `WORKBENCH_WORKSPACE_ROOT`; `lib.mjs` `openWorkflow` falls back to opening the file from the Explorer when Ctrl+P does not list it, e.g. the git-ignored test folder). |
| `node-availability.mjs` | The unavailable-nodes banner and the run-start guards of the workflow editor. The answers of `POST /api/v1/node-explorer/nodes/availability` and `GET /api/v1/node-explorer/nodes/<id>` are controlled through the `intercept` option of `launch()` (status override, 503, hang, delay); `org.example.NotRegistered` is a real unregistered node (UNKNOWN / 404). `banner`: the banner above the canvas without a node list, "Know more" lists names and reasons, never covers the Stop button, absent when every node is live. `icons`: the offline icon on unavailable nodes only, header items in order with no gap (idle, hover, running). `refresh`: the banner's refresh re-checks without reopening, shows a hint when it fails, is busy while checking, writes nothing. `block`: Run and Play refused for a not-registered node (nothing POSTed, messages), an expired node does not block. `unreachable`: 503 or a lookup that hangs past 5 s refuses Run and Play; a later click works; opening shows the workflow at once and warns (non-blocking) that saved definitions are used. `guard`: one start request for a double click and for Run + Play together; edits during the pending lookup; a new node type refuses once. `badid`: a node model `..` is reported as not registered. `schema`: an older saved definition is replaced from the registry in the background after opening; Run and Play send the fresh one. `open`: with lookups and the availability check held the workflow is on the canvas at once and editable; banner, icon and definitions arrive later, an earlier edit survives, a refresh leaves a clean document unmodified. `queue`: 12 node types, at most 4 lookups at once, one per type. `runjoin`: Run/Play join the background lookups (no duplicate at the same time), a long queue wait does not refuse, hung lookups do. `tabclose`: closing the tab starts no more lookups and shows no warning. `selected`: a palette-dropped, never-clicked node does not make Run, Play, validate or flow-variables answer 400. About 14 minutes. |

Every suite fails (exit 1) when a check fails, when no check ran, and when a scenario's browser logged an unexpected console error, uncaught page error or HTTP 4xx/5xx response. The allow-list is in `suites/ui/browser-errors.mjs`: Theia's "view container is disposed" error, the 404 for the missing favicon, and two plugin-host notices of a local workbench build (a Node deprecation warning, and the Kotlin plugin failing to start a language server that a local build does not ship).

### Run them

```bash
make ui                                   # loops, loops-dialog, canvas-theia-theme, schedule-groups, node-docs, terminate-status, partial-run-status, partial-run-editor and node-availability, one after another; fails if any failed
node suites/ui/loops-dialog.mjs           # one suite
ONLY=mouse,payload node suites/ui/loops-dialog.mjs   # some scenarios of one suite
```

What they need:

- The stack from `make up`. The run-state checks also need the feature-base worker (it is part of `make up`). `make up` does not start a workbench or nginx, and `make ui` / `make ui-node-outputs` never start anything: bring them up yourself first (`docker compose -f docker/docker-compose.yml --env-file docker/.env up -d continuum-workbench nginx`); the targets stop with a message when :3002 is not reachable.
- **The browser suites test the compose containers, never a process on the host.** `WORKBENCH_URL` defaults to the compose nginx, `http://127.0.0.1:3002`, which fronts the compose workbench and already forwards `/api-server`, `/credentials-manager` and the `/mqtt` WebSocket, so no extra proxy is needed (the live run-viewer updates and the theme suite's run states work through it). `PASSTHROUGH` defaults to `1` in the Make targets for that reason. The workbench image must be a build that contains the changes under test, so rebuild and retag `projectcontinuum/continuum-workbench` and recreate the `continuum-workbench` container. The suites write their temporary workflows to `docker/example-workflows/.ui-test-tmp/` (git-ignored), the folder the compose workbench mounts as its workspace (`/home/continuum/workspace`).
- `make ui` refuses any other `WORKBENCH_URL` unless `ALLOW_HOST_WORKBENCH=true`. A workbench started on the host (for example `theia start --port 3005`) sees the workspace folder under its host path, so also set `WORKBENCH_WORKSPACE_ROOT=<absolute path of continuum-system-tests/docker/example-workflows>`; if it cannot see the folder, the first scenario fails with "did not open in the workbench". `suites/ui/proxy.mjs` (a streaming reverse proxy on the host) is only for such a host workbench: a host proxy in front of the compose nginx adds latency and made the short-lived SCHEDULED state check in `canvas-theia-theme` miss, so do not use it with Docker.

- Puppeteer. `PUPPETEER_PATH` defaults to the factory tools folder of the Project-Continuum workspace (`../../../.factory/tools/node_modules/puppeteer` relative to `suites/ui/`); set it elsewhere.
- Node on `PATH` (`make ui` runs `node`).

| Variable | Meaning |
|---|---|
| `WORKBENCH_URL` | Workbench to test (default `http://127.0.0.1:3002`, the compose nginx; `make ui` refuses anything else unless `ALLOW_HOST_WORKBENCH=true`) |
| `API_SERVER_URL`, `CREDENTIALS_URL` | Platform URLs (defaults `:8080`, `:8083`) |
| `THEME_WORKER_CONTAINER`, `THEME_HOLD_SCHEDULED` | `canvas-theia-theme.mjs` `runs`: the compose container it pauses (default `continuum-feature-base`) while it records the short-lived SCHEDULED node state, and `false` to not pause it. Needs `docker` |
| `PASSTHROUGH` | Set to `1` when the workbench's own server forwards `/api-server` etc. (the compose nginx does; the Make targets set it) |
| `WORKBENCH_WORKSPACE_ROOT` | Where the workbench sees `docker/example-workflows` (default `/home/continuum/workspace`, the compose mount). Set it to that folder's absolute host path for a workbench started on the host |
| `SHOT_DIR` | Where screenshots go (default `./screenshots`, git-ignored) |
| `PUPPETEER_PATH` | Path to the `puppeteer` package |
| `ONLY` | Comma-separated scenarios of **one** suite (run the suite with `node`; `make ui` refuses it). An unknown name exits 1. `loops.mjs`: `palette`, `badge`, `delete`, `reload` (the last three need `palette`). `loops-dialog.mjs`: `visual`, `run` (includes live and stored structured loop-count checks), `status-contrast`, `shapes`, `dialog`, `design`, `dragout`, `collapse`, `mouse`, `payload`, `r5edges`, `r5resize`, `r5theme` (all of them run by default). `canvas-theia-theme.mjs`: `themefollow`, `scheme`, `dialogs`, `cel`, `runs`, `deep`. `node-outputs.mjs`: `editor`, `tree`, `scheduled`. `schedule-groups.mjs`: `create`, `manage`, `groups`, `paging`, `workflows`, `uri-colon`. `node-docs.mjs`: `docs-title`; `terminate-status.mjs`: `live`, `stuck`, `stuck-readback`, `stuck-cancel`, `grace`, `again`, `refused-second`, `refused`, `closed`, `unreported`; `partial-run-status.mjs`: `setup`, `branch`, `outputs`, `failmix`, `cancelmix`, `themes` (all but `setup` need `setup`); `partial-run-editor.mjs`: `fresh`, `play`, `lock`, `stale`, `stop`, `stopfail`, `loop`, `warning`, `preview`, `reset`, `reject`, `reload`, `header`, `parents`, `consistent`, `failed`, `side`, `middle`, `loopfront`, `duringrun`, `chainduring`, `unlock`, `unlockstate` (`unlock` and `unlockstate` take ~4 min each); `node-availability.mjs`: `banner`, `icons`, `refresh`, `block`, `unreachable`, `guard`, `badid`, `schema`, `open`, `queue`, `runjoin`, `tabclose`, `selected` |
| `NETLOG`, `NETFULL` | Regex; logs matching API responses (`NETFULL=1` logs the full request body) |
| `KEEP` | `loops-dialog.mjs`: keep the temp workspace |
| `DIRS` | `loops-dialog.mjs` drag-out: comma list of `right,below,left,above` |
| `EDITOR_WORKSPACE`, `EDITOR_FILE` | `node-outputs.mjs` `editor`: open this folder (as the workbench sees it) and `.cwf` (with a CreateTable node `2`, e.g. a copy of `AnomalyDetector.cwf`) instead of writing one to `.ui-test-tmp`; for a workbench that cannot see this machine's folders (a remote or codespace workbench) |
| `PROXY_PORT`, `WORKBENCH_UPSTREAM`, `MQTT_WS_URL`, `PROXY_DEBUG` | `proxy.mjs`: listen port (3013), workbench to forward to (default `http://127.0.0.1:3002`), mosquitto WebSocket (default `http://127.0.0.1:31884`), verbose logging |

Loops narrower than about 700 css px hide the condition chip and the CEL-only badge in their header on purpose, so scenarios that read them use loops at least 900 px wide (`widenLoop` in `lib.mjs`).

### Test data

- The suites read the tracked workflow `fixtures/test-workflows/test.cwf` by path (it only supplies node templates) and build the rest in code. Each run uses a fresh temporary workspace (`docker/example-workflows/.ui-test-tmp/systest-<runId>-*`, git-ignored, inside the folder the workbench mounts) that is removed at the end; a crashed run can leave one behind, which is safe to delete. They do not need `make test-workflows`.
- `make test-workflows` (also run by `make up`) copies the tracked fixtures into the git-ignored `docker/example-workflows/`, which the workbench container mounts as its workspace. That is for opening them by hand in the workbench; no suite reads that folder, and `iss-orbit-tracker-loop-showcase.cwf` is such a hand-use example only. Do not edit or track files there.
- `canvas-theia-theme.mjs` changes the workbench's persisted colour theme and ends on Continuum Dark.
- `node-outputs.mjs` and `schedule-groups.mjs` run as `anonymous` (the workbench sends no `x-continuum-user-id`), under `/systest/<runId>/` names (`schedule-groups` `create` and `manage` also use the temporary workspace); runs cannot be deleted, their schedules are deleted in a `finally`. `schedule-groups` schedules use the cron `0 0 1 1 *`, so only the suite's own triggers start runs, and triggers of one schedule are at least 2.2 s apart (scheduled run ids are `<scheduleId>-<time in seconds>`). Old schedules and runs stored with a `<path>/<label>.schedule` name are not recognised by the workbench; clear them before judging the Workflow Runs tree.
- Viewer Cancel and Terminate: `canvas-theia-theme.mjs` (`runs`) checks that the viewer's own Cancel is accepted by the api-server and really cancels the run (cancelling straight against the api-server is only a fallback so the colour checks can go on). The generated client sends `Accept: application/problem+json` for these bodyless calls, while the api-server controller declares `produces = application/json`; that is a platform spec issue, worked around in the workbench (`ApiClients.ts`, `Accept: application/json`). The proxy forwards headers unchanged and is not involved.

## Tests for the test code

```bash
make test     # unit tests for lib/util.js, the registry helpers and the UI helpers (ONLY handling, browser-error allow-list); needs only node
make check    # syntax check of every k6 script, every browser suite (suites/ui/*.mjs), scripts/*.mjs and scripts/registry-ttl.sh
```

These do not need k6 or Docker. They do not run the suites.

## Writing a suite

- Make every request through `tenant(id)` from `lib/tenant.js`, so it carries the header and the metric tag.
- Take base URLs from `lib/config.js`. Do not hardcode ports.
- Assert status codes and the fields you depend on, not whole response bodies.
- Read a run's state from its record (`getStatus` / `waitForTerminal` in `lib/workflows.js`, `GET /api/v1/workflow-runs/{id}`). A successful run ends `FINISHED`. The record is written asynchronously, so poll instead of failing on the first read.
- A test that needs an optional feature worker must check `lib/capabilities.js` first and skip when the nodes are absent.
- Keep k6-only code (`k6/http`, `open()`) out of `lib/util.js`.

See [AGENTS.md](AGENTS.md) for the full contracts.

## Load tests

Load tests answer different questions from the functional suites: where does latency start to climb, what breaks
first, does one tenant slow another, does the system recover, does it drift over time. They are **opt-in and guarded**.

> **Safety.** A run creates workflows, object-store files and database rows that **cannot be deleted through the API**.
> Every load suite refuses to send a single request unless **`ALLOW_LOAD=true`** is set **and** every target host
> (api-server, credentials-server, cluster-manager) is on **`LOAD_ALLOWED_HOSTS`** (default: `localhost,127.0.0.1`).
> The host match is exact, so `localhost.evil.com` does not match `localhost`. Do not add a shared or production host
> to that list. `make down` removes everything a run created on a local stack.

### Before you start

1. **Check the stack is healthy and idle.** `make smoke` should pass. Load numbers are only comparable when the machine
   is otherwise quiet: close other heavy apps, and do not run two load tests at once.
2. **Know your machine.** The default rates assume a small Docker VM (2 CPUs, 8 GB) that also runs Kafka, Temporal,
   Postgres and MinIO. If the feature worker image is `amd64` on Apple silicon it runs under emulation, which is
   slower. Look at `docker info --format 'CPUs={{.NCPU}} Mem={{.MemTotal}}'` and `docker stats --no-stream`.
3. **Start with a short run.** `LOAD_SCALE=0.25` shortens every phase to a quarter. It tells you whether the harness
   works and roughly where you are, but a shortened run measures little (see [Reading the result](#reading-the-result)).
4. **Keep a baseline.** Run the same profile once on a quiet stack and save its `summary-load-*.json` (see
   [Comparing two runs](#comparing-two-runs)). A number without a baseline from the same machine says very little.

### How to run

Settings are environment variables. `make` passes any variable you put on its command line through to the run, so
these are equivalent:

```bash
ALLOW_LOAD=true PROFILE=throughput make load
ALLOW_LOAD=true make load PROFILE=throughput
ALLOW_LOAD=true PROFILE=throughput ./run.sh load       # without make
ALLOW_LOAD=true ./run.sh suites/load/profile.js --out json=run.json   # extra arguments go to k6
```

Each run prints a table with one row per phase and a plain-language summary, and writes the same numbers to
`summary-load-<profile>.json` (git-ignored) so two runs can be compared.

```
phase   offered  for  workflows  success  e2e p50  e2e p95  e2e max  start p95  dropped
step1x    6/min  15s          2   100.0%     2.1s     3.0s     3.1s       48ms        0
step2x   12/min  15s          3   100.0%     1.0s     1.0s     1.0s       24ms        0
step4x   24/min  15s          6   100.0%     1.0s     2.8s     3.1s       27ms        0
step8x   48/min  15s         12   100.0%     2.6s     4.5s     5.1s       60ms        0

- Latency stayed within 2x of the first phase (p95 3.0s) across every phase.
- Every workflow in every phase succeeded.
```

That is a real run (`LOAD_SCALE=0.25`, so each phase is 15 seconds) on a 2-CPU Docker VM. It shows the output format;
the numbers are too few to conclude anything from (2 workflows in the first phase). The columns: **offered** is the
rate k6 tried to apply; **workflows** is how many it started and followed to the end; **e2e** is from the start request
to a final status; **start p95** is the latency of the start request alone; **dropped** is iterations k6 could not
start at all.

### Profiles

Load is applied with k6 **arrival-rate** executors: the offered rate stays constant when the system slows down, which
is what makes saturation visible. (With a fixed number of users, a slow system would simply receive less load and
look fine.) Every phase is its own k6 scenario, so each gets its own numbers. The base rate is `BASE_RATE_PER_MIN`.

| Profile | Shape (base rate B) | Takes | What it finds | Can fail the run |
|---|---|---|---|---|
| `throughput` | B, 2B, 4B, 8B, a minute each | 4 min | the rate where latency starts to climb | every step: success > 99%, e2e and start p95 under the limits, no dropped iterations |
| `stress` | B up to 64B, doubling each minute | 7 min | what breaks first, and at which rate | **aborts** the test when more than 5% of requests or workflows fail |
| `spike` | B for 1 min, **10B for 2 min**, B for 2 min | 5 min | does it recover after a burst? | `before` and `after`; the spike itself may degrade |
| `soak` | B for `SOAK_SEC`, in four equal quarters | `SOAK_SEC` | drift and leaks over time | every quarter |
| `noisy` | a quiet tenant alone, then beside a tenant at `NOISY_FACTOR` x its rate | 5 min | does one tenant slow another? | the quiet tenant (see below) |

All times are at `LOAD_SCALE=1`. `stress` is meant to break the system, so it has no latency gate: it stops itself.

### Realistic examples

Rates are workflows per minute. The fixture workflow (`CreateTable` of 1000 rows, an anomaly detector and a splitter)
takes about 1 to 3 seconds when the stack is idle. Pick the example nearest to your machine and adjust.

**1. Quick check that everything works (about 1 minute)**

```bash
ALLOW_LOAD=true LOAD_SCALE=0.25 make load PROFILE=throughput
```

**2. Capacity of a laptop-sized stack (4 minutes)** The default: starts at one workflow every 10 seconds and doubles
each minute up to 48 per minute. Look for the first row where e2e p95 more than doubles.

```bash
ALLOW_LOAD=true make load PROFILE=throughput
```

**3. Capacity of a larger machine or a cluster (4 minutes)** Start at 30 per minute (0.5 per second), reaching 240.
Raise `MAX_VUS` so k6 is not the limit: at 240 per minute and a 10-second workflow you need about 40 users in flight,
and more as latency grows.

```bash
ALLOW_LOAD=true BASE_RATE_PER_MIN=30 MAX_VUS=300 make load PROFILE=throughput
```

**4. Find the breaking point (7 minutes)** Doubles every minute from 6 to 384 per minute and aborts when more than 5%
of workflows fail. Warning: this pushes the machine to its limit and may make a small Docker VM unresponsive. Do
not run it on a machine you are working on.

```bash
ALLOW_LOAD=true BASE_RATE_PER_MIN=6 MAX_VUS=300 make load PROFILE=stress
```

**5. A traffic burst, then recovery (5 minutes)** A steady 12 per minute, a 2-minute burst of 120, then 12 again. The
question is whether the `after` phase returns to the `before` latency; if it does not, work is queueing and not
draining.

```bash
ALLOW_LOAD=true BASE_RATE_PER_MIN=12 MAX_VUS=200 make load PROFILE=spike
```

**6. Overnight soak (1 hour; run it at night)** A modest constant rate for a long time, to find leaks and drift. Compare
`q1` with `q4`: p95 that creeps up, or success that falls, points to a leak (the worker cache directory and the
api-server's DuckDB connection are known suspects, and nothing deletes object-store files).

```bash
ALLOW_LOAD=true BASE_RATE_PER_MIN=12 SOAK_SEC=3600 make load PROFILE=soak
```

**7. Many tenants, few tenants** Load is spread round-robin over `LOAD_TENANTS` tenants (default 10). Use one tenant to
see the single-tenant ceiling, and 100 to look for per-tenant cost (each tenant has its own rows and filters).

```bash
ALLOW_LOAD=true LOAD_TENANTS=1   make load PROFILE=throughput
ALLOW_LOAD=true LOAD_TENANTS=100 make load PROFILE=throughput
```

**8. Is one tenant slowing another? (5 minutes)** See [Noisy neighbour](#noisy-neighbour).

```bash
ALLOW_LOAD=true NOISY_FACTOR=12 make noisy          # 12x: a moderate neighbour
ALLOW_LOAD=true NOISY_FACTOR=20 MAX_VUS=200 make noisy   # 20x: heavy
```

**9. A stricter gate for CI** Fail the run when a step is slower than you will accept.

```bash
ALLOW_LOAD=true E2E_P95_MAX_MS=8000 START_P95_MAX_MS=300 make load PROFILE=throughput
```

**10. A slower platform behind a network** Longer waits before a workflow counts as timed out, and less polling.

```bash
ALLOW_LOAD=true WORKFLOW_TIMEOUT_SEC=300 POLL_INTERVAL_SEC=2 API_SERVER_URL=http://localhost:8081 make load
```

### Noisy neighbour

This is the multi-tenant load test: does one tenant flooding the system slow down another?

1. **Baseline.** In `setup()` the quiet tenant runs `CALIBRATION_RUNS` (6) workflows alone on the idle stack. The
   baseline is their **p90**, not the median: one workflow's time varies from run to run (about 1 s to 3 s on a small
   stack), and against a median that ordinary idle variation would be reported as a slowdown caused by the neighbour.
2. **Limit.** `max(FAIRNESS_MAX_RATIO x baseline, baseline + FAIRNESS_SLACK_MS)`. The slack stops a very fast stack
   from turning ordinary jitter into a failure.
3. **Test.** The quiet tenant keeps a steady rate (`QUIET_RATE_PER_MIN`, default the base rate); after `ALONE_SEC` a
   second tenant floods the system at `NOISY_FACTOR` x that rate. Every quiet workflow is checked against the limit, in
   both phases (the idle phase proves the limit is not set too tight).
4. **Verdict.** More than 95% of the quiet tenant's workflows must finish OK within the limit. The report ends with
   a `Fairness PASS` or `Fairness FAIL` line with the counts. That line, not the latency table, decides the exit code.
   The table is a comparison of p95s; a single workflow over the limit fails the run even when the p95 ratio is fine.
   With fewer than 20 quiet workflows (a shortened `LOAD_SCALE`) one slow workflow is enough to fail the 95% rule, and
   the report says so. Run it at `LOAD_SCALE=1` before trusting a verdict.

The platform has no per-tenant isolation of compute today: all tenants share the Temporal task queues and the workers.
So when the neighbour is heavy enough to saturate the workers, the quiet tenant waits in the same queue and the test
fails. That is a finding about the platform, not a flaw in the test. On a small stack, a 20x neighbour is expected to
fail it, while a neighbour that does not saturate the stack (about 8x on a 2-CPU VM) should pass. A deployment with
more workers, or per-tenant task queues, would behave differently and this test measures it.

### Load settings

All variables, with their defaults. Anything not listed here is not read by the load suites.

**Safety**

| Variable | Default | Meaning |
|---|---|---|
| `ALLOW_LOAD` | `false` | must be `true`, or the run refuses to start |
| `LOAD_ALLOWED_HOSTS` | `localhost,127.0.0.1` | comma-separated hosts that may be loaded; matched exactly |

**Shape of the load**

| Variable | Default | Meaning |
|---|---|---|
| `PROFILE` | `throughput` | `throughput`, `stress`, `spike` or `soak` (`make noisy` is its own target) |
| `BASE_RATE_PER_MIN` | `6` | workflows per minute at the first step. One every 10 s is gentle for a 2-CPU Docker VM |
| `LOAD_SCALE` | `1` | multiplies every phase length (`0.25` is a quarter of the time, `2` is double) |
| `SOAK_SEC` | `600` | total length of the `soak` profile, split into four quarters |
| `LOAD_TENANTS` | `10` | tenants the load is spread over, round-robin |
| `MAX_VUS` | `100` | cap on k6 virtual users per phase. Hitting it shows up as `dropped` iterations |

**What counts as a pass** (gated phases only)

| Variable | Default | Meaning |
|---|---|---|
| `E2E_P95_MAX_MS` | `30000` | highest end-to-end p95 a gated phase may show |
| `START_P95_MAX_MS` | `1000` | highest p95 of the start request alone |

**Waiting for workflows**

| Variable | Default | Meaning |
|---|---|---|
| `WORKFLOW_TIMEOUT_SEC` | `120` | how long to wait for one workflow to reach a final status before counting it failed |
| `POLL_INTERVAL_SEC` | `1` | how often to ask for its status. More polling adds load of its own |

**Noisy neighbour**

| Variable | Default | Meaning |
|---|---|---|
| `QUIET_RATE_PER_MIN` | `BASE_RATE_PER_MIN` | the quiet tenant's steady rate |
| `NOISY_FACTOR` | `8` | the neighbour's rate as a multiple of the quiet tenant's |
| `FAIRNESS_MAX_RATIO` | `2` | how many times its idle baseline the quiet tenant may take |
| `FAIRNESS_SLACK_MS` | `2000` | never tighter than the baseline plus this |
| `CALIBRATION_RUNS` | `6` | idle workflows run first to measure the baseline |
| `ALONE_SEC` / `NOISE_SEC` | `120` / `180` | length of the quiet-alone phase and of the loud phase (both scaled by `LOAD_SCALE`) |

**Targets** (shared with the other suites): `API_SERVER_URL`, `CREDENTIALS_URL`, `CLUSTER_MANAGER_URL`, `AUTH_MODE`.

### Reading the result

- **Look at the first row where latency doubles.** The findings line says it: "Latency doubles at step4x (24/min)".
  Below that rate the platform keeps up; above it, work queues.
- **Success below 100% means workflows failed or timed out**, not just that they were slow. A workflow that cannot
  even be started counts as failed. Check `WORKFLOW_TIMEOUT_SEC` before blaming the platform: a workflow still queued
  at the timeout is a failure.
- **`dropped` > 0** means k6 could not start the planned number of iterations. The report works out which of two things
  it is, using the rate and the measured latency (a phase needs about *rate x latency* virtual users):
  - the phase needed **more** users than `MAX_VUS`: raise `MAX_VUS`. The numbers for that phase describe k6.
  - the phase needed **far fewer** than `MAX_VUS`: the cap is not the cause. Workflows took so long that they piled
    up while the phase ran, so the platform was already saturated.
- **A short run measures little.** At `LOAD_SCALE=0.25` a phase is 15 seconds, so a "p95" may be one workflow. The
  harness check is fine; do not draw capacity conclusions from it.
- **Latency that rises across the phases of a flat profile is a finding.** In `soak`, `q4` slower than `q1` at the same
  rate means something accumulates.
- **The machine is small.** A 2-CPU Docker VM also hosts Kafka, Temporal and Postgres, and an `amd64` worker under
  emulation is slower still. Compare runs on the *same* machine; absolute numbers say little.
- **A run that finishes no workflow** reports "No workflow ran, so there is no report" and writes no result file.
  Never read an empty result as a fast one.

### Comparing two runs

Each run writes `summary-load-<profile>.json`. Copy it aside before the next run overwrites it, then compare with `jq`
(installed on most machines):

```bash
cp summary-load-throughput.json baseline-throughput.json      # keep the run you trust
ALLOW_LOAD=true make load PROFILE=throughput                  # change something, run again

jq -rs '
  def sec: if . == null then "-" else ((. / 100 | round) / 10 | tostring) + "s" end;
  [.[0].phases, .[1].phases] as [$a, $b]
  | ["phase","offered/min","p95 before","p95 after","change"],
    ( range(0; ($a|length)) as $i
      | [ $a[$i].phase, ($a[$i].rate|tostring), ($a[$i].e2eP95|sec), ($b[$i].e2eP95|sec),
          (if ($a[$i].e2eP95 and $b[$i].e2eP95) then "\((($b[$i].e2eP95 / $a[$i].e2eP95 - 1) * 100) | round)%" else "-" end) ] )
  | @tsv' baseline-throughput.json summary-load-throughput.json | column -t -s $'\t'
```

```
phase   offered/min  p95 before  p95 after  change
step1x  6            3s          4.5s       50%
step2x  12           1s          -          -
step4x  24           2.8s        4.2s       50%
step8x  48           4.5s        6.8s       50%
```

A `-` means that phase finished no workflow in one of the runs. Differences under about 20% between two runs of the same
profile are usually noise on a small machine; run each twice before concluding anything.

To keep the full k6 metrics as well, add `--out json=run.json` (large) or `--summary-export summary.json` (small).

### Cleaning up

A load run leaves workflow runs, objects in the `continuum-worker-storage` bucket and rows in Postgres. Everything it
created is named with the `systest-<runId>` prefix. On a local stack `make down` removes the lot (it deletes the
volumes). On a shared stack there is no API to delete workflow runs, so clean up by that prefix in the database and the
bucket, and think twice before loading a shared stack at all.

## Known limitations

All suites have been run successfully against the compose stack. What they do not cover yet:

- The branch for a node that is **not** registered (the "feature-base is not serving" failure) has not been exercised, only the case where the nodes are present.
- The isolation suite has been seen to pass, but not to fail. Before relying on it, break an ownership check on purpose (for example remove the owner check in the api-server's `cancelWorkflow`) and confirm the run goes red.
- Cancel and terminate are exercised on a workflow that is cancelled right after it starts. That race is intermittent, so run `suites/api/workflow.js` several times after any change to the orchestration service.
- Node output is stored and addressed by the run's workflow id (`{remote}<workflowId>/<nodeId>/<executionFolder>/output.<port>.parquet`, one execution folder per worker attempt). `data.js`, `isolation.js`, `schedules.js` and `loops.js` need a platform and a feature-base worker built against it with that layout (0.0.23 and later). A worker built against an older starter stores outputs under a different id, so the output reads are 404 and those suites fail.

## Roadmap

1. **Workbench suite** (the Theia UI itself; planned for later). The cluster-manager API suite is done. The gateway and knime-scheduler are not part of the core platform and have no suites.
2. **Load tests** are in: throughput, stress, spike, soak and noisy-neighbour (above). Not done: a read-heavy profile (many tenants paging `/data`, `/workflow-runs` and `/list`), Prometheus remote-write output, and a nightly CI run.
3. **Optional per-feature tests**: each feature declares the node classes it needs and is skipped when its worker is not deployed.
4. **CI**: smoke, API and tenancy on every pull request; a nightly load run.
