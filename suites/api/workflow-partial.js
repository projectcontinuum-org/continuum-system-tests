// api-server: POST /api/v1/workflow/partial (run only what one target node needs, reusing the cached outputs of earlier
// runs of the caller). setup() makes three full runs whose stored outputs are the caches the partial runs send: the
// fixture chain 2 (CreateTable) -> 3 (AnomalyDetectorZScore) -> 6 (ConditionalSplitter), the same chain with a second
// branch 2 -> 7 (7 is a copy of 3), and a one-iteration loop workflow seed -> [L: score] -> after. Covered: valid
// requests (a reused node keeps the stored reference of the run that wrote it, an executed node stores a new one, and
// each is read back with the id the documentation names; so is an unrelated node that keeps a cached output), every
// rejection rule with its exact messages, each rule of the cached-location format on its own, body-level handling,
// tenant isolation, the loop rules, reuse of cached flow variables, and cancel and terminate of a running partial run.
// Needs the feature-base worker, the built-in Loop (orchestration service) and a platform that has the endpoint. Run:
//   ./run.sh suites/api/workflow-partial.js
import { check, fail, sleep } from 'k6';
import { Counter } from 'k6/metrics';
import { cfg } from '../../lib/config.js';
import { tenant, tenantIds } from '../../lib/tenant.js';
import { FIXTURE_NODES, missingNodes } from '../../lib/capabilities.js';
import { expectHidden, outputPath, startWorkflow, waitForRecord, waitForTerminal, workflowModel } from '../../lib/workflows.js';
import { isolationViolations } from '../../lib/metrics.js';
import { LOOP_NODE_MODEL, nodeState, nodeTemplates } from '../../lib/loopmodel.js';
import { cheapLimitLoop, defaultVariable, seedVariableLoop } from '../../lib/loopscenarios.js';
import {
  brokenLocations,
  flattenTree,
  isProblemJson,
  isTerminal,
  joinReference,
  newRunId,
  referenceOf,
  safeJson,
  sameJson,
  sameMessages,
  splitReference,
  storedUnder,
  withBranch,
  withOutputsRunId,
  withPortData,
} from '../../lib/util.js';

export const options = {
  vus: 1,
  iterations: 1,
  setupTimeout: '300s',
  // The default function ends with `completed.add(1)`. An exception anywhere in it ends the iteration early, which the
  // checks rate alone would not notice (it counts only the checks that ran); the last threshold fails the run then.
  thresholds: { checks: ['rate==1'], isolation_violations: ['count==0'], partial_suite_completed: ['count==1'] },
};

const completed = new Counter('partial_suite_completed');

// The loop workflows are built from the node data of the fixture.
const templates = nodeTemplates(JSON.parse(open('../../fixtures/workflows/anomaly-detector.json')));
// The flow variable that the node `seed` of the loop workflows sets when it runs; the cached seed carries it.
const SEED_STATUS = defaultVariable(templates.CreateTableNodeModel.nodeModel, 'seed', 'executionStatus');

const A = cfg.apiServer;
const P = '/api/v1/workflow/partial';
const WF = '/api/v1/workflow';
const R = '/api/v1/workflow-runs';
const NE = '/api/v1/node-explorer';
const RUN_PATH = (id) => `${R}/${encodeURIComponent(id)}`;
const STOP_GRACE_MS = 5000; // the api-server's grace period between a stop signal and Temporal's hard stop

// The table outputs of the fixture chain: node 6 (ConditionalSplitter) has two ports, the others one.
const FIXTURE_OUTPUTS = [['2', 'data'], ['3', 'data'], ['6', 'low'], ['6', 'high']];

// The fixture chain with a second branch out of node 2: 2 -> 3 -> 6 and 2 -> 7, where node 7 is a copy of node 3. For
// the target 3, node 7 is neither an ancestor of it nor downstream of it: an unrelated node.
const forkOf = (model) => withBranch(model, { from: '2', copyOf: '3', newId: '7' });
const FORK_OUTPUTS = [...FIXTURE_OUTPUTS, ['7', 'data']];

// The platform's rejection texts: the partial-run rules (PartialRunRequestValidator) and the checks of the cached
// outputs (CachedOutputLocationChecker). A list is written the way Kotlin prints one: `[a, b]`.
const list = (ids) => `[${ids.join(', ')}]`;
const RULE = {
  notANode: (target) => `Target '${target}' is not a node of the workflow`,
  unknownCached: (ids) => `Cached output(s) for ${list(ids)} do not belong to a node of the workflow`,
  notUpstreamClosed: (cached, missing) => `Cached output(s) of ${list(cached)} cannot be trusted: ancestor(s) ${list(missing)} have no output`,
  missingTargetAncestors: (target, missing) =>
    `Target '${target}' cannot run: ancestor unit(s) ${list(missing)} have no cached result`,
  noReusableResult: (ids) => `Cached output(s) of node(s) ${list(ids)} contain no reusable result`,
  targetHasOutput: (target) => `Target '${target}' cannot run: it already has an output`,
  targetInLoop: (target, loop, members) =>
    `Target '${target}' cannot run: it is part of loop '${loop}', which runs fully, but node(s) ${list(members)} of it already have outputs`,
  downstreamHasOutput: (target, ids) => `Target '${target}' cannot run: node(s) ${list(ids)} downstream of it already have outputs`,
};
const OUTPUT = (node, port) => `Cached output '${port}' of node '${node}' `;
const NOT_YOURS = (node, port) => `${OUTPUT(node, port)}does not point to an output of one of your runs.`;
const BAD_LOCATION = (node, port) =>
  `${OUTPUT(node, port)}has an invalid location; expected '{remote}<workflowId>/<nodeId>/<executionFolder>/output.<port>.parquet' of this node and port.`;
const OBJECT_DATA = (node, port) => `${OUTPUT(node, port)}has object data, which only the '$variable' port may carry.`;
const NEITHER = (node, port) => `${OUTPUT(node, port)}has data that is neither a stored table location nor flow variables.`;
const UNREADABLE = 'Failed to read request';

export function setup() {
  const runId = cfg.runId || newRunId();
  const [owner, other] = tenantIds(runId, ['partial', 'partial-other']);
  const t = tenant(owner);

  const missing = missingNodes(t, FIXTURE_NODES);
  if (missing.length > 0) {
    fail(`feature-base worker is not serving: ${missing.join(', ')}`);
  }
  // A capability probe: a platform without the endpoint answers 404/405 to anything, a platform with it answers 400.
  const probe = t.post(A, P, {}, { endpoint: 'partial_probe' });
  if (probe.status === 404 || probe.status === 405) {
    fail(`POST ${P} answered ${probe.status}: the running api-server does not have the partial run endpoint`);
  }
  // The orchestration service registers the built-in Loop at start-up (with retries), so it may appear a little later.
  const deadline = Date.now() + cfg.loopRegistrationTimeoutSec * 1000;
  while (missingNodes(t, [LOOP_NODE_MODEL]).length > 0) {
    if (Date.now() > deadline) {
      fail(`the built-in Loop is not registered after ${cfg.loopRegistrationTimeoutSec}s: is the orchestration service running?`);
    }
    sleep(2);
  }
  const found = flattenTree(safeJson(t.get(A, `${NE}/search?query=Loop`).body)).find((i) => i.id === LOOP_NODE_MODEL);
  const registeredLoop = found ? found.nodeInfo : undefined;

  // The full run of the fixture chain: its stored outputs are the cache of most requests below.
  const { workflowId, startedAt } = startWorkflow(t, runId);
  if (!workflowId) {
    fail('workflow did not start');
  }
  const final = waitForTerminal(t, workflowId, startedAt);
  const full = waitForRecord(t, workflowId, (r) => r.status === 'FINISHED' && FIXTURE_OUTPUTS.every(([node, port]) => referenceOf(r, node, port) !== undefined), 45);
  if (!full || FIXTURE_OUTPUTS.some(([node, port]) => referenceOf(full, node, port) === undefined)) {
    fail(`the full run ${workflowId} (${final}) did not store the outputs of nodes 2, 3 and 6: there is nothing to cache`);
  }

  // The same for the fork of the chain, 2 -> 3 -> 6 and 2 -> 7: its stored outputs include those of the unrelated node 7.
  const forkStart = t.post(A, WF, forkOf(workflowModel(runId, owner, 'partial-fork-full')), { endpoint: 'partial_setup_fork' });
  const forkWorkflowId = forkStart.status === 200 ? (safeJson(forkStart.body) || {}).workflowId : undefined;
  if (!forkWorkflowId) {
    fail(`the fork workflow did not start: ${forkStart.status} ${forkStart.body}`);
  }
  const forkRecord = waitForRecord(t, forkWorkflowId, (r) => r.status === 'FINISHED' && FORK_OUTPUTS.every(([node, port]) => referenceOf(r, node, port) !== undefined), 60);
  if (!forkRecord || FORK_OUTPUTS.some(([node, port]) => referenceOf(forkRecord, node, port) === undefined)) {
    fail(`the fork run ${forkWorkflowId} did not finish with outputs for nodes 2, 3, 6 and 7`);
  }

  // The same for a loop workflow, one iteration: seed -> [L: score] -> after. It has no stored output for L itself.
  const loopModel = cheapLimitLoop({ runId, tenant: owner, label: 'partial-loop-full', templates, registeredLoop }, 1);
  const loopStart = t.post(A, WF, loopModel, { endpoint: 'partial_setup_loop' });
  const loopWorkflowId = loopStart.status === 200 ? (safeJson(loopStart.body) || {}).workflowId : undefined;
  if (!loopWorkflowId) {
    fail(`the loop workflow did not start: ${loopStart.status} ${loopStart.body}`);
  }
  const loopRecord = waitForRecord(t, loopWorkflowId, (r) => r.status === 'FINISHED' && ['seed', 'score', 'after'].every((node) => referenceOf(r, node) !== undefined), 60);
  if (!loopRecord || ['seed', 'score', 'after'].some((node) => referenceOf(loopRecord, node) === undefined)) {
    fail(`the loop run ${loopWorkflowId} did not finish with outputs for seed, score and after`);
  }

  return {
    runId,
    owner,
    other,
    workflowId,
    final,
    full,
    outputs: mapOf(full),
    registeredLoop,
    fork: { workflowId: forkWorkflowId, final: forkRecord.status, record: forkRecord, outputs: mapOf(forkRecord) },
    loop: { workflowId: loopWorkflowId, final: loopRecord.status, record: loopRecord, outputs: mapOf(loopRecord) },
  };
}

/** The `nodeToOutputMap` of a run record. */
const mapOf = (record) => (record && record.data && record.data.nodeToOutputMap) || {};

/** The `data` of one port in a `nodeToOutputMap`: a stored location, flow variables, or undefined. */
const portData = (map, node, port) => ((map[node] || {})[port] || {}).data;

/** A deep copy of the cached outputs of the named nodes only, as a client would send them. */
function cacheOf(outputs, nodeIds) {
  const out = {};
  for (const id of nodeIds) {
    out[id] = JSON.parse(JSON.stringify(outputs[id] || {}));
  }
  return out;
}

/** Number of runs the tenant owns (`page.totalElements` of the run list), or -1 when the list could not be read. */
function runCount(client) {
  const res = client.get(A, `${R}?size=1`, { endpoint: 'runs_count' });
  const body = res.status === 200 ? safeJson(res.body) : undefined;
  return body && body.page ? body.page.totalElements : -1;
}

/** True when the run list did not change: both counts were read (-1 is a failed read) and are equal. */
const unchanged = (before, after) => before >= 0 && after >= 0 && after === before;

/** The problem of a response: `ok` (400 problem+json), title, detail, pointer, workflow id and the errors with their texts. */
function problemOf(res) {
  const body = safeJson(res.body) || {};
  const errors = Array.isArray(body.errors) ? body.errors : [];
  return {
    ok: res.status === 400 && isProblemJson(res.headers['Content-Type']),
    title: body.title,
    detail: body.detail,
    pointer: body.pointer,
    workflowId: body.workflowId,
    errors,
    messages: errors.map((e) => e.message),
  };
}

/** A partial run request as `client`. */
function startPartial(client, workflow, targetNodeId, nodeToOutputsMap, endpoint = 'partial_start') {
  return client.post(A, P, { workflow, targetNodeId, nodeToOutputsMap }, { endpoint });
}

/** The workflow id a start answered with, or undefined when it was not a 200. */
const idOf = (res) => (res.status === 200 ? (safeJson(res.body) || {}).workflowId : undefined);

/** The checks every rejected request passes: 400 problem+json with this title, exactly these messages, no run id. */
function expectRejected(res, label, title, messages) {
  const p = problemOf(res);
  if (!sameMessages(p.messages, messages)) {
    console.warn(`${label}: expected ${JSON.stringify(messages)}, got ${JSON.stringify(p.messages)}`);
  }
  check(res, {
    [`${label}: 400 problem+json titled "${title}"`]: () => p.ok && p.title === title,
    [`${label}: exactly the expected messages`]: () => sameMessages(p.messages, messages),
    [`${label}: no workflow id is returned`]: () => p.workflowId === undefined,
  });
  return p;
}

/**
 * A request that reuses another tenant's data must be refused. Accepting it is an isolation violation, counted in
 * `isolation_violations` like the hidden reads (`expectHidden`); `expectRejected` checks the shape of the refusal.
 */
function expectNotAccepted(res, name, tenantId) {
  const accepted = res.status >= 200 && res.status < 300;
  if (accepted) {
    isolationViolations.add(1, { tenant: tenantId, check: name });
  }
  check(res, { [`${name}: not accepted (isolation)`]: () => !accepted }, { tenant: tenantId });
}

/**
 * Polls until the run has `finalStatus` and `ready(record)` holds, or ends in another final status (then there is
 * nothing more to wait for), then reads the record once more: the message-bridge writes it asynchronously, so the last
 * node events can land after the final status.
 */
function awaitRun(client, workflowId, ready = () => true, timeoutSec = 90, finalStatus = 'FINISHED') {
  const record = waitForRecord(client, workflowId, (r) => isTerminal(r.status) && (r.status !== finalStatus || ready(r)), timeoutSec);
  if (!record || !isTerminal(record.status)) {
    return record;
  }
  sleep(1);
  return waitForRecord(client, workflowId, () => true, 5) || record;
}

/** The record of a run as `client`, or undefined. */
function readRun(client, workflowId) {
  const res = client.get(A, RUN_PATH(workflowId), { endpoint: 'partial_run_get' });
  return res.status === 200 ? safeJson(res.body) : undefined;
}

/** Polls the record for up to `timeoutMs`: every distinct status seen, in order, and the last record. */
function watchStatuses(client, workflowId, timeoutMs, until) {
  const deadline = Date.now() + timeoutMs;
  const statuses = [];
  let record;
  while (Date.now() < deadline) {
    record = readRun(client, workflowId);
    const status = record ? record.status : 'NO RECORD';
    if (statuses[statuses.length - 1] !== status) {
      statuses.push(status);
    }
    if (until && until(record)) {
      break;
    }
    sleep(0.25);
  }
  return { statuses, record };
}

export default function (d) {
  const ctx = {
    d,
    t: tenant(d.owner),
    o: tenant(d.other),
    wf: (label) => workflowModel(d.runId, d.owner, `partial-${label}`),
    otherWf: (label) => workflowModel(d.runId, d.other, `partial-${label}`),
    loopBase: (label) => ({ runId: d.runId, tenant: d.owner, label: `partial-loop-${label}`, templates, registeredLoop: d.registeredLoop }),
  };

  check(d, {
    'setup: the full run reached FINISHED': (x) => x.final === 'FINISHED',
    'setup: the full run stored outputs for nodes 2, 3 and 6': (x) => FIXTURE_OUTPUTS.every(([node, port]) => referenceOf(x.full, node, port) !== undefined),
    'setup: the loop run reached FINISHED and stored outputs for seed, score and after': (x) =>
      x.loop.final === 'FINISHED' && ['seed', 'score', 'after'].every((node) => referenceOf(x.loop.record, node) !== undefined),
    'setup: the stored references of both runs are under the id of the run that wrote them': (x) =>
      FIXTURE_OUTPUTS.every(([node, port]) => storedUnder(referenceOf(x.full, node, port), x.workflowId)) &&
      ['seed', 'score', 'after'].every((node) => storedUnder(referenceOf(x.loop.record, node), x.loop.workflowId)),
    'setup: the fork run reached FINISHED and stored outputs for nodes 2, 3, 6 and 7, each under its own id': (x) =>
      x.fork.final === 'FINISHED' && x.fork.workflowId !== x.workflowId && FORK_OUTPUTS.every(([node, port]) => storedUnder(referenceOf(x.fork.record, node, port), x.fork.workflowId)),
    'setup: the cached seed of the loop run carries its own flow variable (SUCCESS)': (x) => portData(x.loop.outputs, 'seed', '$variable') !== undefined && portData(x.loop.outputs, 'seed', '$variable')[SEED_STATUS] === 'SUCCESS',
  });

  const first = happyPaths(ctx);
  unrelatedCachedNode(ctx);
  rejections(ctx);
  locationRules(ctx);
  bodyRules(ctx);
  tenancy(ctx, first);
  loopRules(ctx);
  flowVariables(ctx);
  stopping(ctx);

  // Last statement: an exception in any section above ends the iteration before this line.
  completed.add(1);
}

/**
 * Where the stored outputs of a partial run's record lie, compared with `earlier` (`{id, map}`: the run whose outputs
 * were sent as the cache). A reused output keeps what that run stored: the same reference, under the earlier run's id
 * and not under the new run's, and the node's whole entry as it was sent. An output the new run wrote is stored under
 * the new run's id and is not the earlier run's file.
 */
function expectStored(label, record, runId, earlier, { reused = [], written = [] }) {
  const map = mapOf(record);
  const checks = {};
  for (const node of new Set(reused.map(([n]) => n))) {
    checks[`${label}: the entry of reused node ${node} is exactly the cached one`] = () => map[node] !== undefined && sameJson(map[node], earlier.map[node]);
  }
  for (const [node, port] of reused) {
    const reference = portData(map, node, port);
    checks[`${label}: reused output ${node}/${port} keeps the reference the earlier run stored`] = () => typeof reference === 'string' && reference === portData(earlier.map, node, port);
    checks[`${label}: reused output ${node}/${port} is stored under the earlier run's id, not the new run's`] = () => storedUnder(reference, earlier.id) && !storedUnder(reference, runId);
  }
  for (const [node, port] of written) {
    const reference = portData(map, node, port);
    checks[`${label}: output ${node}/${port} is stored under the new run's id, not the earlier run's`] = () => storedUnder(reference, runId) && !storedUnder(reference, earlier.id);
    checks[`${label}: output ${node}/${port} is a new file, not the earlier run's`] = () => typeof reference === 'string' && reference !== portData(earlier.map, node, port);
  }
  check(record, checks);
}

/** Valid requests start a PartialWorkflow run the owner alone can read; a reused node keeps what an earlier run stored. */
function happyPaths({ d, t, o, wf }) {
  const earlier = { id: d.workflowId, map: d.outputs };
  const before = runCount(t);

  // Target 3 with node 2 cached: 2 is reused, 3 runs, 6 is never requested.
  const first = startPartial(t, wf('a'), '3', cacheOf(d.outputs, ['2']));
  const id = idOf(first);
  const firstBody = safeJson(first.body) || {};
  check(first, {
    'a valid partial request is 200': (r) => r.status === 200,
    'the response has a workflow id and a warnings list': () => typeof id === 'string' && id.length > 0 && Array.isArray(firstBody.warnings),
    'the partial run has an id of its own, not the id of the run it reuses': () => id !== d.workflowId,
  });
  if (!id) {
    return undefined;
  }
  const record = awaitRun(t, id, (r) => referenceOf(r, '3') !== undefined);
  check(record, {
    'the partial run is recorded with workflowType PartialWorkflow, owned by the caller': (r) => !!r && r.workflowType === 'PartialWorkflow' && r.ownedBy === d.owner,
    'the partial run reaches FINISHED at 100%': (r) => !!r && r.status === 'FINISHED' && r.progressPercentage === 100,
    'the cached node is SUCCESS (reused)': (r) => nodeState(r, '2').status === 'SUCCESS',
    'the target node is SUCCESS': (r) => nodeState(r, '3').status === 'SUCCESS',
    'a node downstream of the target is NOT_REQUESTED and has no output': (r) => nodeState(r, '6').status === 'NOT_REQUESTED' && mapOf(r)['6'] === undefined,
  });
  expectStored('target 3 with node 2 cached', record, id, earlier, { reused: [['2', 'data']], written: [['3', 'data']] });
  const afterFirst = runCount(t);
  check(null, { 'the accepted request added exactly one run to the owner list': () => before >= 0 && afterFirst === before + 1 });
  // Pair with the owner read above: another tenant cannot read the partial run.
  expectHidden(o.get(A, RUN_PATH(id), { endpoint: 'partial_run_other' }), 'the partial run record', d.other);

  readingOutputs({ d, t, o }, id, record);

  // Target 6 with 2 and 3 cached: both are reused, only the target runs.
  const second = startPartial(t, wf('b'), '6', cacheOf(d.outputs, ['2', '3']));
  const secondId = idOf(second);
  check(second, { 'target 6 with 2 and 3 cached is 200': (r) => r.status === 200 && !!secondId });
  if (secondId) {
    const rec = awaitRun(t, secondId, (r) => referenceOf(r, '6', 'low') !== undefined && referenceOf(r, '6', 'high') !== undefined);
    check(rec, {
      'the target after cached ancestors runs to SUCCESS and the run is FINISHED at 100%': (r) => !!r && r.status === 'FINISHED' && r.progressPercentage === 100 && nodeState(r, '6').status === 'SUCCESS',
      'the cached ancestors are SUCCESS (reused)': (r) => nodeState(r, '2').status === 'SUCCESS' && nodeState(r, '3').status === 'SUCCESS',
    });
    expectStored('target 6 with 2 and 3 cached', rec, secondId, earlier, { reused: [['2', 'data'], ['3', 'data']], written: [['6', 'low'], ['6', 'high']] });
  }

  // An empty cache cannot run a target with ancestors.
  const beforeEmpty = runCount(t);
  const third = startPartial(t, wf('c'), '3', {});
  check(third, {
    'an empty nodeToOutputsMap is rejected (400)': (r) => r.status === 400 &&
      (safeJson(r.body) || {}).detail?.includes('ancestor unit(s) [2] have no cached result'),
  });
  check(null, { 'the rejected empty cache adds no run': () => runCount(t) === beforeEmpty });

  // An omitted nodeToOutputsMap is accepted like an empty one.
  const fourth = t.post(A, P, { workflow: wf('d'), targetNodeId: '2' }, { endpoint: 'partial_start' });
  const fourthId = idOf(fourth);
  check(fourth, { 'an omitted nodeToOutputsMap is accepted (200)': (r) => r.status === 200 && !!fourthId });
  if (fourthId) {
    const rec = awaitRun(t, fourthId, (r) => referenceOf(r, '2') !== undefined);
    check(rec, {
      'with the map omitted the run is FINISHED at 100% and the target runs (SUCCESS)': (r) => !!r && r.status === 'FINISHED' && r.progressPercentage === 100 && nodeState(r, '2').status === 'SUCCESS',
      'with the map omitted the nodes after the target are NOT_REQUESTED and have no output': (r) =>
        ['3', '6'].every((node) => nodeState(r, node).status === 'NOT_REQUESTED' && mapOf(r)[node] === undefined),
    });
    expectStored('target 2 with the map omitted', rec, fourthId, earlier, { written: [['2', 'data']] });
  }

  // The output of an earlier partial run can be cached by the next request: node 3 comes from the first partial run.
  const fifth = startPartial(t, wf('e'), '6', { ...cacheOf(d.outputs, ['2']), ...cacheOf(mapOf(record), ['3']) });
  const fifthId = idOf(fifth);
  check(fifth, { 'the output of an earlier partial run can be cached too (200)': (r) => r.status === 200 && !!fifthId });
  if (fifthId) {
    const rec = awaitRun(t, fifthId, (r) => referenceOf(r, '6', 'low') !== undefined && referenceOf(r, '6', 'high') !== undefined);
    check(rec, {
      'with node 3 cached from a partial run the target runs to SUCCESS and the run is FINISHED at 100%': (r) => !!r && r.status === 'FINISHED' && r.progressPercentage === 100 && nodeState(r, '6').status === 'SUCCESS',
    });
    expectStored('target 6 with node 2 from the full run and node 3 from a partial run', rec, fifthId, earlier, { reused: [['2', 'data']], written: [['6', 'low'], ['6', 'high']] });
    expectStored('target 6 with node 2 from the full run and node 3 from a partial run', rec, fifthId, { id, map: mapOf(record) }, { reused: [['3', 'data']] });
  }

  return { id, record };
}

/** A page (5 rows) of the output `data` of a node, as `client`: the read that the documentation describes. */
function readOutput(client, workflowId, node) {
  return client.get(A, outputPath(workflowId, { nodeId: node, outputId: 'data' }, 0, 5), { endpoint: 'partial_output_read' });
}

/** The number of rows in the page that `readOutput` got, or -1 when it was not a 200 page. */
function rowsOf(res) {
  const page = res.status === 200 ? safeJson(res.body) : undefined;
  return page && Array.isArray(page.data) ? page.data.length : -1;
}

/**
 * How the stored outputs of the first partial run are read. An executed node is read with the id of the partial run. A
 * reused node's output was written by the earlier run and stays under that run's id, so it is readable through either
 * the partial run id or the earlier producer id.
 */
function readingOutputs({ d, t, o }, partialId, record) {
  const earlierId = (splitReference(referenceOf(record, '2')) || {}).workflowId;

  const executed = readOutput(t, partialId, '3');
  check(executed, {
    'an executed node of a partial run is read with the id of the partial run (200)': (r) => r.status === 200,
    'the page of the executed node holds the 5 rows asked for': () => rowsOf(executed) === 5,
  });
  const reused = readOutput(t, earlierId, '2');
  check(reused, {
    'the reference a partial run keeps for a reused node starts with the id of the earlier run': () => earlierId === d.workflowId,
    'a reused node is read with the id of the run that produced it (200)': (r) => r.status === 200,
    'the page of the reused node holds the 5 rows asked for': () => rowsOf(reused) === 5,
  });
  const reusedByPartial = readOutput(t, partialId, '2');
  check(reusedByPartial, {
    'a reused node read with the id of the partial run follows its stored producer reference (200)': (r) => r.status === 200,
    'the page of the reused node read through the partial run holds the 5 rows asked for': () => rowsOf(reusedByPartial) === 5,
  });
  // Paired with the owner reads above: another tenant gets 404 for both.
  expectHidden(readOutput(o, partialId, '3'), 'the output of an executed node, read with the id of the partial run', d.other);
  expectHidden(readOutput(o, earlierId, '2'), 'the output of a reused node, read with the id of the run that produced it', d.other);
}

/**
 * A node that the target neither needs nor feeds can keep a cached output, as long as the cache is upstream-closed (its
 * own ancestors have outputs too). The partial run does not touch it: it is NOT_REQUESTED, its record entry stays what
 * the original run stored, and, like any reused output, it is read with the id of the run that produced it. In the fork
 * of the fixture chain (2 -> 3 -> 6 and 2 -> 7) node 7 is such a node for the target 3, with node 2 cached next to it.
 */
function unrelatedCachedNode({ d, t, wf }) {
  const label = 'an unrelated node with a cached output';
  const original = { id: d.fork.workflowId, map: d.fork.outputs };
  const res = startPartial(t, forkOf(wf('fork')), '3', cacheOf(d.fork.outputs, ['2', '7']), 'partial_unrelated_start');
  const id = idOf(res);
  check(res, { [`${label}: the partial request is accepted (200)`]: (r) => r.status === 200 && !!id });
  if (!id) {
    return;
  }
  const record = awaitRun(t, id, (r) => referenceOf(r, '3') !== undefined);
  check(record, {
    [`${label}: the run is FINISHED at 100%`]: (r) => !!r && r.status === 'FINISHED' && r.progressPercentage === 100,
    [`${label} is NOT_REQUESTED: the run does not touch it`]: (r) => nodeState(r, '7').status === 'NOT_REQUESTED',
    [`${label}: the cached ancestor and the target are SUCCESS`]: (r) => nodeState(r, '2').status === 'SUCCESS' && nodeState(r, '3').status === 'SUCCESS',
    [`${label}: the node after the target is NOT_REQUESTED and, not cached, has no output`]: (r) => nodeState(r, '6').status === 'NOT_REQUESTED' && mapOf(r)['6'] === undefined,
    [`${label}: the reference the record keeps for it starts with the id of the original run`]: (r) =>
      (splitReference(referenceOf(r, '7')) || {}).workflowId === d.fork.workflowId && d.fork.workflowId !== id,
  });
  expectStored(label, record, id, original, { reused: [['2', 'data'], ['7', 'data']], written: [['3', 'data']] });

  // Its output stays under the original run: both the original and partial run ids can read it.
  const byOriginal = readOutput(t, d.fork.workflowId, '7');
  check(byOriginal, {
    [`${label} is read with the id of the run that produced it (200)`]: (r) => r.status === 200,
    [`the page of ${label} holds the 5 rows asked for`]: () => rowsOf(byOriginal) === 5,
  });
  const byPartial = readOutput(t, id, '7');
  check(byPartial, {
    [`${label}, read with the id of the partial run, follows its stored producer reference (200)`]: (r) => r.status === 200,
    [`the page of ${label} read through the partial run holds the 5 rows asked for`]: () => rowsOf(byPartial) === 5,
  });
}

/** The five rules of the request, each broken on its own: 400 with the rule's exact message, and no run left behind. */
function rejections({ d, t, wf }) {
  const before = runCount(t);
  const sent = (...ids) => cacheOf(d.outputs, ids);

  const cases = [
    ['the target already has an output', wf('r1'), '3', sent('2', '3'), [RULE.targetHasOutput('3')]],
    ['a node downstream of the target has an output', wf('r2'), '3', sent('2', '6'), [RULE.notUpstreamClosed(['6'], ['3']), RULE.downstreamHasOutput('3', ['6'])]],
    ['an unknown target node', wf('r3'), 'nope', {}, [RULE.notANode('nope')]],
    ['an unknown cached node', wf('r4'), '3', { ghost: sent('2')['2'] }, [RULE.unknownCached(['ghost']), RULE.missingTargetAncestors('3', ['2'])]],
    ['a target with an uncached ancestor', wf('r5'), '6', sent('3'), [RULE.missingTargetAncestors('6', ['2'])]],
  ];
  for (const [label, workflow, target, map, messages] of cases) {
    expectRejected(startPartial(t, workflow, target, map, 'partial_rule'), label, 'Invalid workflow', messages);
  }

  // The rules are reported before the locations are checked: a request that breaks a rule and also has an invalid
  // location is answered by the rule alone.
  const both = startPartial(t, wf('r6'), '3', withPortData(sent('2', '3'), '2', 'data', 'nowhere'), 'partial_rule');
  expectRejected(both, 'a request that breaks a rule and has an invalid location', 'Invalid workflow', [RULE.targetHasOutput('3')]);

  // An invalid workflow gets the same 400 as POST /api/v1/workflow.
  const badStart = t.post(A, WF, { ...wf('bad'), version: 0 }, { endpoint: 'start_invalid' });
  const badPartial = startPartial(t, { ...wf('bad'), version: 0 }, '3', {}, 'partial_invalid');
  const fromStart = problemOf(badStart);
  const fromPartial = problemOf(badPartial);
  check(badPartial, {
    'an invalid workflow in a partial request is 400 problem+json': () => fromPartial.ok,
    'it has the same status, title and detail as the ordinary start': () =>
      badStart.status === badPartial.status && fromStart.title === fromPartial.title && fromStart.detail === fromPartial.detail,
    'it has the same errors as the ordinary start': () => fromStart.errors.length > 0 && sameJson(fromStart.errors, fromPartial.errors),
    'it returns no workflow id': () => fromPartial.workflowId === undefined,
  });

  const after = runCount(t);
  check(null, { 'no rejected request left a run behind': () => unchanged(before, after) });
}

/** Each rule of the cached-location format on its own, and what the data of a cached port may be. */
function locationRules({ d, t, wf }) {
  const before = runCount(t);
  const cache = cacheOf(d.outputs, ['2']);

  // A location that breaks exactly one rule of the format, on the only cached port of node 2 (target 3).
  for (const [label, location] of brokenLocations(portData(d.outputs, '2', 'data'), '3')) {
    const res = startPartial(t, wf('loc'), '3', withPortData(cache, '2', 'data', location), 'partial_location');
    const p = expectRejected(res, `a cached location ${label}`, 'Invalid workflow', [BAD_LOCATION('2', 'data')]);
    check(res, { [`a cached location ${label}: the one error names node 2`]: () => p.errors.length === 1 && p.errors[0].node === '2' });
  }

  // What the data of a cached port may be: a stored table location on a table port, flow variables (an object) on the
  // '$variable' port only; the result of a failed node is never reused.
  const entry = (changes) => ({ ...JSON.parse(JSON.stringify(cache['2'].data)), ...changes });
  const kinds = [
    ['object data on a table port', { data: entry({ data: { 'a.b': 1 } }) }, OBJECT_DATA('2', 'data')],
    ['a number as data', { data: entry({ data: 42 }) }, NEITHER('2', 'data')],
    ['a list as data', { data: entry({ data: [1, 2] }) }, NEITHER('2', 'data')],
    ['a boolean as data', { data: entry({ data: true }) }, NEITHER('2', 'data')],
    ['an empty string as data', { data: entry({ data: '' }) }, BAD_LOCATION('2', 'data')],
    ['plain text as data', { data: entry({ data: 'not a location' }) }, BAD_LOCATION('2', 'data')],
    [
      'status FAILED on a table port',
      { data: entry({ status: 'FAILED' }) },
      [RULE.noReusableResult(['2']), RULE.missingTargetAncestors('3', ['2'])],
    ],
    [
      'a $error port',
      { $error: entry({ data: 'boom', status: 'FAILED' }) },
      [RULE.noReusableResult(['2']), RULE.missingTargetAncestors('3', ['2'])],
    ],
  ];
  for (const [label, ports, message] of kinds) {
    const res = startPartial(t, wf('kind'), '3', { 2: ports }, 'partial_location');
    const messages = Array.isArray(message) ? message : [message];
    const p = expectRejected(res, `a cached output with ${label}`, 'Invalid workflow', messages);
    const hasLocationErrors = !Array.isArray(message);
    check(res, {
      [`a cached output with ${label}: ${hasLocationErrors ? 'the location errors name node 2' : 'the partial-rule errors have no node field'}`]:
        () => p.errors.every((error) => (hasLocationErrors ? error.node === '2' : error.node === undefined)),
    });
  }

  // Every cached output is checked, and the errors of all of them are reported.
  const twoBroken = withPortData(withPortData(cacheOf(d.outputs, ['2', '3']), '2', 'data', 'nowhere'), '3', 'data', 'nowhere');
  const twoRes = startPartial(t, wf('loc2'), '6', twoBroken, 'partial_location');
  const two = expectRejected(twoRes, 'two cached outputs with an invalid location', 'Invalid workflow', [BAD_LOCATION('2', 'data'), BAD_LOCATION('3', 'data')]);
  check(twoRes, { 'two cached outputs with an invalid location: the errors name node 2 and node 3': () => two.errors.map((e) => e.node).sort().join() === '2,3' });

  // A valid output next to an invalid one is not reported: only the invalid one is.
  const mixed = { ...cacheOf(d.outputs, ['2']), ...withOutputsRunId(cacheOf(d.outputs, ['3']), `${d.runId}-no-such-run`) };
  const mixedRes = startPartial(t, wf('loc3'), '6', mixed, 'partial_location');
  const one = expectRejected(mixedRes, 'a valid output next to one under a run that does not exist', 'Invalid workflow', [NOT_YOURS('3', 'data')]);
  check(mixedRes, { 'a valid output next to one under a run that does not exist: the one error names node 3': () => one.errors.length === 1 && one.errors[0].node === '3' });

  const after = runCount(t);
  check(null, { 'no request with an invalid location left a run behind': () => unchanged(before, after) });
}

/** Body-level failures: a body that is not JSON, a field that is missing or null, a NUL character. */
function bodyRules({ d, t, wf }) {
  const before = runCount(t);
  const cache = cacheOf(d.outputs, ['2']);
  const withField = (field, value) => {
    const copy = cacheOf(d.outputs, ['2']);
    copy['2'].data[field] = value;
    return copy;
  };

  // A body that is not JSON at all. postRaw sends the text as it is; t.post would encode a string as a JSON string.
  const marker = `systest-${d.runId}-partial-marker`;
  const garbage = `{"workflow":{"name":"${marker}","nodes":[{"id":"${marker}"`;
  const raw = t.postRaw(A, P, garbage, 'application/json', { endpoint: 'partial_not_json' });
  const rawStart = t.postRaw(A, WF, garbage, 'application/json', { endpoint: 'start_not_json' });
  const fromRaw = problemOf(raw);
  const fromStart = problemOf(rawStart);
  check(raw, {
    'a body that is not JSON is 400 problem+json titled "Bad Request"': () => fromRaw.ok && fromRaw.title === 'Bad Request',
    'a body that is not JSON has one error, "Failed to read request"': () => sameMessages(fromRaw.messages, [UNREADABLE]),
    'a body that is not JSON is answered like the ordinary start (status, title, detail, errors)': () =>
      raw.status === rawStart.status && fromRaw.title === fromStart.title && fromRaw.detail === fromStart.detail && sameJson(fromRaw.errors, fromStart.errors),
    'a body that is not JSON is not echoed and returns no workflow id': () => raw.body.indexOf(marker) === -1 && fromRaw.workflowId === undefined,
  });

  const unreadable = [
    ['a body that is a JSON string, not an object', t.post(A, P, 'garbage', { endpoint: 'partial_not_object' })],
    ['a request without targetNodeId', t.post(A, P, { workflow: wf('m1'), nodeToOutputsMap: {} }, { endpoint: 'partial_missing_field' })],
    ['a request without workflow', t.post(A, P, { targetNodeId: '3', nodeToOutputsMap: {} }, { endpoint: 'partial_missing_field' })],
    ['a cached port whose data is null', startPartial(t, wf('m3'), '3', withPortData(cache, '2', 'data', null), 'partial_missing_field')],
    ['a cached port whose status is null', startPartial(t, wf('m4'), '3', withField('status', null), 'partial_missing_field')],
  ];
  for (const [label, res] of unreadable) {
    expectRejected(res, label, 'Bad Request', [UNREADABLE]);
  }

  // A NUL character is refused wherever it is, before any rule is applied, with a pointer to the field that holds it.
  const parts = splitReference(portData(d.outputs, '2', 'data'));
  const nulLocation = joinReference({ ...parts, folder: `${parts.folder}\u0000x` });
  const nulCases = [
    ['a NUL character in the workflow name', '/workflow/name', startPartial(t, { ...wf('nul1'), name: `${wf('nul1').name}\u0000x` }, '3', cache, 'partial_nul')],
    ['a NUL character inside a segment of a cached location', '/nodeToOutputsMap/2/data/data', startPartial(t, wf('nul2'), '3', withPortData(cache, '2', 'data', nulLocation), 'partial_nul')],
    ['a NUL character in the target node id', '/targetNodeId', startPartial(t, wf('nul3'), '3\u0000', cache, 'partial_nul')],
  ];
  for (const [label, pointer, res] of nulCases) {
    const p = problemOf(res);
    check(res, {
      [`${label} is 400 problem+json titled "Invalid request body"`]: () => p.ok && p.title === 'Invalid request body',
      [`${label}: the problem points at ${pointer}`]: () => p.pointer === pointer && (p.detail || '').indexOf(pointer) >= 0,
      [`${label}: the answer holds no NUL and no workflow id`]: (r) => r.body.indexOf('\u0000') === -1 && p.workflowId === undefined,
    });
  }

  const after = runCount(t);
  check(null, { 'no body-level failure left a run behind': () => unchanged(before, after) });
}

/** Cached locations are checked against the caller's runs: another tenant's run cannot be told from a missing one. */
function tenancy({ d, t, o, wf, otherWf }, first) {
  const cache = cacheOf(d.outputs, ['2']);
  const missingId = `${d.runId}-no-such-run`;

  // The owner passes with the same locations (the pairing check for the isolation checks below).
  const own = startPartial(t, wf('t-own'), '3', cache, 'partial_tenancy_owner');
  const ownId = idOf(own);
  check(own, { 'the owner can reuse the locations of their own run (200)': (r) => r.status === 200 && !!ownId });
  if (ownId) {
    const rec = awaitRun(t, ownId, (r) => referenceOf(r, '3') !== undefined);
    expectStored('the owner reusing their own run', rec, ownId, { id: d.workflowId, map: d.outputs }, { reused: [['2', 'data']], written: [['3', 'data']] });
  }

  const beforeOther = runCount(o);
  const foreign = startPartial(o, otherWf('t-foreign'), '3', cache, 'partial_tenancy_other');
  const missing = startPartial(o, otherWf('t-missing'), '3', withOutputsRunId(cache, missingId), 'partial_tenancy_missing');
  const pf = expectRejected(foreign, 'another tenant reusing the owner\'s locations', 'Invalid workflow', [NOT_YOURS('2', 'data')]);
  expectNotAccepted(foreign, 'another tenant reusing the owner\'s locations', d.other);
  const pm = expectRejected(missing, 'a location under a run that does not exist', 'Invalid workflow', [NOT_YOURS('2', 'data')]);
  check(null, {
    'the rejection of another tenant\'s location names node 2': () => pf.errors.length === 1 && pf.errors[0].node === '2',
    'the rejection of a location under a missing run names node 2': () => pm.errors.length === 1 && pm.errors[0].node === '2',
    'a foreign run and a nonexistent run give identical errors, title and detail (no probing of run ids)': () =>
      sameJson(pf.errors, pm.errors) && pf.title === pm.title && pf.detail === pm.detail,
    'the rejection of another tenant\'s location does not echo the owner\'s workflow id': () => (foreign.body || '').indexOf(d.workflowId) < 0,
    'the rejection of a location under a missing run does not echo the id that was sent': () => (missing.body || '').indexOf(missingId) < 0,
    'the rejection of a location under a missing run does not echo the owner\'s workflow id': () => (missing.body || '').indexOf(d.workflowId) < 0,
  });

  // The outputs that a partial run stored belong to its owner too (the owner reuses them in the happy paths above).
  if (first) {
    const crossRes = startPartial(o, otherWf('t-partial'), '6', cacheOf(mapOf(first.record), ['2', '3']), 'partial_tenancy_partial_run');
    const cross = expectRejected(crossRes, 'another tenant reusing the outputs of the owner\'s partial run', 'Invalid workflow', [NOT_YOURS('2', 'data'), NOT_YOURS('3', 'data')]);
    check(crossRes, { 'another tenant reusing the outputs of the owner\'s partial run: the errors name node 2 and node 3': () => cross.errors.map((e) => e.node).sort().join() === '2,3' });
    expectNotAccepted(crossRes, 'another tenant reusing the outputs of the owner\'s partial run', d.other);
  }
  const afterOther = runCount(o);
  check(null, { 'no request of the other tenant started a run': () => unchanged(beforeOther, afterOther) });
}

/** A loop runs as one unit: the requests that would split it are rejected, the others re-run it completely. */
function loopRules({ d, t, loopBase }) {
  const earlier = { id: d.loop.workflowId, map: d.loop.outputs };
  const model = (label) => cheapLimitLoop(loopBase(label), 1);
  const sent = (...ids) => cacheOf(d.loop.outputs, ids);
  const before = runCount(t);

  const rejected = [
    ['a loop member as the target while it already has an output', 'score', ['seed', 'score'], [RULE.targetInLoop('score', 'L', ['score'])]],
    ['a loop member cached without the node before the loop', 'after', ['score'], [RULE.missingTargetAncestors('after', ['seed'])]],
    [
      'the node before the loop as the target while a member of the loop has an output',
      'seed',
      ['score'],
      [RULE.notUpstreamClosed(['score'], ['seed']), RULE.downstreamHasOutput('seed', ['score'])],
    ],
    [
      'the node before the loop as the target while the node after the loop has an output',
      'seed',
      ['after'],
      [RULE.notUpstreamClosed(['after'], ['L', 'seed']), RULE.downstreamHasOutput('seed', ['after'])],
    ],
    [
      'a loop member as the target while the node after the loop has an output',
      'score',
      ['seed', 'after'],
      [RULE.notUpstreamClosed(['after'], ['L']), RULE.downstreamHasOutput('score', ['after'])],
    ],
  ];
  rejected.forEach(([label, target, cached, messages], i) => {
    expectRejected(startPartial(t, model(`rule-${i}`), target, sent(...cached), 'partial_loop_rule'), label, 'Invalid workflow', messages);
  });
  const afterRejected = runCount(t);
  check(null, { 'no rejected loop request left a run behind': () => unchanged(before, afterRejected) });

  // Accepted: the loop re-runs completely (it ends WARNING at its limit of one iteration).
  const loopRan = (r) => nodeState(r, 'L').status === 'WARNING' && /limit of 1 iterations/.test(nodeState(r, 'L').message || '');
  const run = (label, workflowLabel, target, cached, ready) => {
    const res = startPartial(t, model(workflowLabel), target, sent(...cached), 'partial_loop_start');
    const id = idOf(res);
    check(res, { [`${label} is accepted (200)`]: (r) => r.status === 200 && !!id });
    return id ? { id, record: awaitRun(t, id, ready) } : undefined;
  };

  // A loop before the target re-runs, and the cached output of its member is replaced by the new run's.
  const label1 = 'a loop before the target, one of its members cached';
  const before1 = run(label1, 'before-target', 'after', ['seed', 'score'], (r) => referenceOf(r, 'after') !== undefined);
  if (before1) {
    check(before1.record, {
      [`${label1}: the run is FINISHED at 100%, the loop ran again and the target is SUCCESS`]: (r) =>
        !!r && r.status === 'FINISHED' && r.progressPercentage === 100 && loopRan(r) && nodeState(r, 'after').status === 'SUCCESS',
    });
    expectStored(label1, before1.record, before1.id, earlier, { reused: [['seed', 'data']], written: [['score', 'data'], ['after', 'data']] });
  }

  // A target inside the loop, and the loop itself as the target, run the whole loop; what follows the loop is not requested.
  for (const [label, workflowLabel, target] of [
    ['a target inside a loop', 'member-target', 'score'],
    ['the loop itself as the target', 'loop-target', 'L'],
  ]) {
    const result = run(label, workflowLabel, target, ['seed'], (r) => referenceOf(r, 'score') !== undefined);
    if (result) {
      check(result.record, {
        [`${label}: the run is FINISHED at 100% and the whole loop ran (WARNING at its limit)`]: (r) => !!r && r.status === 'FINISHED' && r.progressPercentage === 100 && loopRan(r),
        [`${label}: the node after the loop is NOT_REQUESTED and has no output`]: (r) => nodeState(r, 'after').status === 'NOT_REQUESTED' && mapOf(r).after === undefined,
      });
      expectStored(label, result.record, result.id, earlier, { reused: [['seed', 'data']], written: [['score', 'data']] });
    }
  }
}

/** The flow variables of a reused node reach the nodes that run after it: the cached `$variable` output is what they see. */
function flowVariables({ d, t, loopBase }) {
  const earlier = { id: d.loop.workflowId, map: d.loop.outputs };
  const model = (label) => seedVariableLoop(loopBase(label));
  const seed = () => cacheOf(d.loop.outputs, ['seed']);
  const run = (label, workflowLabel, cached, finalStatus, ready) => {
    const res = startPartial(t, model(workflowLabel), 'score', cached, 'partial_variable_start');
    const id = idOf(res);
    check(res, { [`${label} is accepted (200)`]: (r) => r.status === 200 && !!id });
    return id ? { id, record: awaitRun(t, id, ready, 90, finalStatus) } : undefined;
  };
  const loopEnded = (r) => ['SUCCESS', 'WARNING', 'FAILED'].includes(nodeState(r, 'L').status);

  // The cached seed carries its variable: the condition before the first iteration is true, the loop runs once.
  const withVariables = 'a reused node with its flow variables';
  const kept = run(withVariables, 'variables-kept', seed(), 'FINISHED', loopEnded);
  if (kept) {
    check(kept.record, {
      [`${withVariables}: the run is FINISHED at 100% and the loop saw the variable (it ran once, WARNING at its limit)`]: (r) =>
        !!r && r.status === 'FINISHED' && r.progressPercentage === 100 && nodeState(r, 'L').status === 'WARNING' && /limit of 1 iterations/.test(nodeState(r, 'L').message || ''),
      [`${withVariables}: the target is SUCCESS and the node after the loop is NOT_REQUESTED`]: (r) => nodeState(r, 'score').status === 'SUCCESS' && nodeState(r, 'after').status === 'NOT_REQUESTED',
    });
    expectStored(withVariables, kept.record, kept.id, earlier, { reused: [['seed', 'data']], written: [['score', 'data']] });
  }

  // Without the `$variable` entry the loop has no variable to read: the run does not invent one from the node's status.
  const withoutEntry = seed();
  delete withoutEntry.seed.$variable;
  const withoutVariables = 'a reused node without its flow variables';
  const lost = run(withoutVariables, 'variables-lost', withoutEntry, 'FAILED', loopEnded);
  if (lost) {
    check(lost.record, {
      [`${withoutVariables}: the run ends FAILED`]: (r) => !!r && r.status === 'FAILED',
      [`${withoutVariables}: the loop fails because the variable is not set`]: (r) =>
        nodeState(r, 'L').status === 'FAILED' && (nodeState(r, 'L').message || '').indexOf(`flow variable '${SEED_STATUS}' is not set`) >= 0,
      [`${withoutVariables}: the target is SKIPPED and the node after the loop is NOT_REQUESTED`]: (r) => nodeState(r, 'score').status === 'SKIPPED' && nodeState(r, 'after').status === 'NOT_REQUESTED',
    });
  }

  // A changed value is what the loop sees: the condition is false before the first iteration, so the loop does not run.
  const changedValue = 'a reused node with another value of its flow variable';
  const changedCache = withPortData(seed(), 'seed', '$variable', { ...seed().seed.$variable.data, [SEED_STATUS]: 'NOPE' });
  const changed = run(changedValue, 'variables-changed', changedCache, 'FINISHED', loopEnded);
  if (changed) {
    check(changed.record, {
      [`${changedValue}: the run is FINISHED at 100% and the loop did not run (the condition was false)`]: (r) =>
        !!r && r.status === 'FINISHED' && r.progressPercentage === 100 && nodeState(r, 'L').status === 'SUCCESS' && /Condition was false before the first iteration/.test(nodeState(r, 'L').message || ''),
      [`${changedValue}: the target is SKIPPED`]: (r) => nodeState(r, 'score').status === 'SKIPPED',
    });
  }
}

/** A running partial run can be terminated and cancelled, by its owner only. */
function stopping(ctx) {
  stopChecks(ctx, 'terminate', 'TERMINATED');
  stopChecks(ctx, 'cancel', 'CANCELLED');
}

/**
 * A partial run of the 200-iteration loop (about 30 s) with the loop's node before it reused, stopped with `how` while
 * the loop iterates. The loop's node stays BUSY in the record: the record keeps what the run last reported.
 */
function stopChecks({ d, t, o, loopBase }, how, finalStatus) {
  const label = `a running partial run, ${how}`;
  const iterating = /^Iteration ([2-9]|\d\d+) of 200$/;
  const res = startPartial(t, cheapLimitLoop(loopBase(`stop-${how}`), 200), 'score', cacheOf(d.loop.outputs, ['seed']), 'partial_stop_start');
  const id = idOf(res);
  check(res, { [`${label}: the 200-iteration partial run is accepted (200)`]: (r) => r.status === 200 && !!id });
  if (!id) {
    return;
  }
  const stopPath = `${WF}/${encodeURIComponent(id)}/${how}?reason=system-test`;
  let stopped = false;
  try {
    const running = watchStatuses(t, id, 30000, (r) => !!r && r.status === 'RUNNING' && iterating.test(nodeState(r, 'L').message || ''));
    check(running.record, {
      [`${label}: it is RUNNING, the loop iterates and the reused node is SUCCESS`]: (r) =>
        !!r && r.status === 'RUNNING' && iterating.test(nodeState(r, 'L').message || '') && nodeState(r, 'seed').status === 'SUCCESS',
    });

    // Another tenant cannot stop it; the owner can.
    expectHidden(o.post(A, stopPath, null, { endpoint: `partial_${how}_other` }), `${label} by another tenant`, d.other);
    check(readRun(t, id), { [`${label}: the request of another tenant left the run RUNNING`]: (r) => !!r && r.status === 'RUNNING' });
    const stop = t.post(A, stopPath, null, { endpoint: `partial_${how}` });
    stopped = stop.status === 204;
    check(stop, { [`${label}: the request of the owner is 204`]: () => stopped });

    const ended = watchStatuses(t, id, STOP_GRACE_MS + 10000, (r) => !!r && r.status === finalStatus);
    check(ended, {
      [`${label}: the record ends ${finalStatus} and shows no other final status`]: (w) =>
        !!w.record && w.record.status === finalStatus && w.statuses.every((s) => s === 'RUNNING' || s === finalStatus),
      [`${label}: the reused node stays SUCCESS and the node after the loop is NOT_REQUESTED`]: (w) =>
        nodeState(w.record, 'seed').status === 'SUCCESS' && nodeState(w.record, 'after').status === 'NOT_REQUESTED',
      [`${label}: the record keeps the loop as the run last reported it (BUSY, not reset)`]: (w) => nodeState(w.record, 'L').status === 'BUSY',
    });
    const held = watchStatuses(t, id, 3000);
    check(held, { [`${label}: the record stays ${finalStatus} 3 s later`]: (w) => w.statuses.length === 1 && w.statuses[0] === finalStatus });
    expectHidden(o.get(A, RUN_PATH(id), { endpoint: 'partial_stop_record_other' }), `${label}: the record of the stopped run`, d.other);
  } finally {
    if (!stopped) {
      // Never leave a 30 s loop running behind a failed check.
      t.post(A, `${WF}/${encodeURIComponent(id)}/terminate?reason=system-test`, null, { endpoint: 'partial_stop_cleanup' });
    }
  }
}
