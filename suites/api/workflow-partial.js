// api-server: POST /api/v1/workflow/partial (run what one target node needs: the ancestors that have a cached output of
// an earlier run of the caller are reused, the other ancestors run in the same run). setup() makes full runs whose
// stored outputs are the caches the partial runs send: the fixture chain 2 (CreateTable) -> 3 (AnomalyDetectorZScore)
// -> 6 (ConditionalSplitter); the chain with a second branch 2 -> 7 (7 is a copy of 3); the chain with one node after
// each port of the splitter, 6.low -> 8 and 6.high -> 9 (copies of 3); a diamond in which one node, J (Column Join),
// reads two providers, 2 -> 3 and 2 -> 7, 3 -> J.left and 7 -> J.right, J -> K (Text Normalizer); two splitters that
// feed two joins, 3 -> 6 and 3 -> 7 (both Conditional Splitters), 6.low and 7.low -> lowJoin, 6.high and 7.high ->
// highJoin; a one-iteration loop workflow seed -> [L: score] -> after; a loop with two members, seed -> [L: score ->
// second] -> after -> below, plus seed -> side; two loops in a row, seed -> [L1: a1] -> [L2: b1] -> after; and a splitter
// that feeds a loop member and a plain node, 6.low -> [L: m1] and 6.high -> R, both read by a join Z. Covered: valid
// requests (an empty, omitted or partial cache is valid for any target; a reused node keeps the stored reference of the
// run that wrote it, an executed node stores a new one, and each is read back with the id the documentation names and
// holds the table a full run computes; so is an unrelated node that keeps a cached output), every rejection rule with
// its exact messages (among them the consistency of the cache: a cached node needs each of its providers cached, with a
// reusable result on the port it reads, and none of them may run again in the same request: because a node that has to
// run reads another port of it that is not cached, or because it is part of a loop the target needs that cannot be
// reused (a loop is reused only when every work member has a reusable cached output; otherwise it runs completely); each
// such request is refused and creates no run), each rule of the cached-location format on its own, body-level handling, tenant
// isolation, the loop rules, reuse of cached flow variables, and cancel and terminate of a running partial run. Needs
// the feature-base worker, the built-in Loop (orchestration service) and a platform that has the endpoint; the checks
// that need Column Join (the diamond, the splitter pair, the splitter that feeds a loop member) are skipped, not failed,
// when the worker does not serve it (and the diamond also needs Text Normalizer). Run:
//   ./run.sh suites/api/workflow-partial.js
import { check, fail, sleep } from 'k6';
import { Counter } from 'k6/metrics';
import { cfg } from '../../lib/config.js';
import { tenant, tenantIds } from '../../lib/tenant.js';
import { FIXTURE_NODES, missingNodes } from '../../lib/capabilities.js';
import { expectHidden, outputPath, startWorkflow, waitForRecord, waitForTerminal, workflowModel } from '../../lib/workflows.js';
import { isolationViolations } from '../../lib/metrics.js';
import { LOOP_NODE_MODEL, edge, loopNode, nodeState, nodeTemplates, workflowNode, workflowOf } from '../../lib/loopmodel.js';
import { cheapLimitLoop, defaultVariable, seedVariableLoop, serialLoops, twoMemberLoop, varRef } from '../../lib/loopscenarios.js';
import {
  brokenLocations,
  flattenTree,
  isProblemJson,
  isTerminal,
  joinReference,
  newRunId,
  pageContent,
  referenceOf,
  safeJson,
  sameJson,
  sameMessages,
  splitReference,
  storedUnder,
  withBranch,
  withOutputsRunId,
  withPortData,
  withPortStatus,
  withoutPort,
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

// The fixture chain with a node after each port of node 6: 6.low -> 8 and 6.high -> 9 (8 and 9 are copies of 3). Node 8
// reads the port `low` of node 6 and node 9 reads `high`, which tells a cached port from a cached node.
const starOf = (model) =>
  withBranch(withBranch(model, { from: '6', fromPort: 'low', copyOf: '3', newId: '8' }), { from: '6', fromPort: 'high', copyOf: '3', newId: '9' });
const STAR_OUTPUTS = [...FIXTURE_OUTPUTS, ['8', 'data'], ['9', 'data']];

// A diamond with a node of two inputs: 2 -> 3 and 2 -> 7 (7 is a copy of 3), 3.data -> J.left and 7.data -> J.right, and
// J.output -> K. J (Column Join) has two direct providers, 3 and 7; K (Text Normalizer) is a plain node after it. Both are
// feature-base nodes: setup() takes their node data from the palette, and without them the diamond checks are skipped.
const ANALYTICS = 'org.projectcontinuum.feature.base.analytics.node.';
const JOIN_NODE = `${ANALYTICS}ColumnJoinNodeModel`;
const NORMALIZER_NODE = `${ANALYTICS}TextNormalizerNodeModel`;
const DIAMOND_OUTPUTS = [['2', 'data'], ['3', 'data'], ['7', 'data'], ['J', 'output'], ['K', 'data']];
// Column Join joins on a column of each table; the tables here need not have it (a missing value is an empty text).
const JOIN_PROPERTIES = { columnNameLeft: 'name', columnNameRight: 'name', outputColumnName: 'both' };
const diamondOf = ({ runId, tenant: owner, label, join, normalizer }) =>
  workflowOf({
    runId,
    tenant: owner,
    label,
    nodes: [
      workflowNode({ id: '2', template: templates.CreateTableNodeModel, x: 0, y: 100 }),
      workflowNode({ id: '3', template: templates.AnomalyDetectorZScoreNodeModel, x: 300, y: 0 }),
      workflowNode({ id: '7', template: templates.AnomalyDetectorZScoreNodeModel, x: 300, y: 200 }),
      workflowNode({ id: 'J', template: join, properties: JOIN_PROPERTIES, x: 600, y: 100 }),
      workflowNode({ id: 'K', template: normalizer, properties: { inputCol: 'both', outputCol: 'clean' }, x: 900, y: 100 }),
    ],
    edges: [edge('2', 'data', '3', 'data'), edge('2', 'data', '7', 'data'), edge('3', 'data', 'J', 'left'), edge('7', 'data', 'J', 'right'), edge('J', 'output', 'K', 'data')],
  });

// Two splitters that feed two joins: 2 -> 3, 3 -> 6 and 3 -> 7 (node 7 is a copy of the Conditional Splitter 6), then
// 6.low -> lowJoin.left and 7.low -> lowJoin.right, 6.high -> highJoin.left and 7.high -> highJoin.right (Column Join).
// A join has two providers with two ports each, so a request can make both providers run again at once (the target
// highJoin reads their `high` ports: leave `high` out of both). The edge from 7 into lowJoin is written first, so the
// providers' order in a message (sorted: 6, 7) is not just the order of the edges.
const TWIN_OUTPUTS = [['2', 'data'], ['3', 'data'], ['6', 'low'], ['6', 'high'], ['7', 'low'], ['7', 'high'], ['lowJoin', 'output'], ['highJoin', 'output']];
const twinOf = (model, join) => {
  const twin = withBranch(model, { from: '3', copyOf: '6', newId: '7' });
  return {
    ...twin,
    nodes: [
      ...twin.nodes,
      workflowNode({ id: 'lowJoin', template: join, properties: JOIN_PROPERTIES, x: 900, y: 0 }),
      workflowNode({ id: 'highJoin', template: join, properties: JOIN_PROPERTIES, x: 900, y: 300 }),
    ],
    edges: [
      ...twin.edges,
      edge('7', 'low', 'lowJoin', 'right'),
      edge('6', 'low', 'lowJoin', 'left'),
      edge('6', 'high', 'highJoin', 'left'),
      edge('7', 'high', 'highJoin', 'right'),
    ],
  };
};

// The table outputs of the loop workflow: the loop node L itself stores none, only the nodes around and inside it.
const LOOP_OUTPUTS = [['seed', 'data'], ['score', 'data'], ['after', 'data']];
// The same for the loop with two members: seed -> [L: score -> second] -> after -> below, and seed -> side.
const LOOP2_OUTPUTS = [['seed', 'data'], ['score', 'data'], ['second', 'data'], ['after', 'data'], ['below', 'data'], ['side', 'data']];
// The same for two loops in a row: seed -> [L1: a1] -> [L2: b1] -> after.
const SERIAL_OUTPUTS = [['seed', 'data'], ['a1', 'data'], ['b1', 'data'], ['after', 'data']];

// A splitter that feeds a loop member and a plain node, both read by a join: 2 -> 3 -> 6, 6.low -> [L: m1] and 6.high ->
// R (m1 and R are copies of 3), m1 -> Z.left and R -> Z.right (Z is a Column Join). With the target Z the loop is needed,
// and node 6, cached without its `high` port, has to run again for R. The loop ends WARNING at its limit of one iteration.
const FORCED_OUTPUTS = [['2', 'data'], ['3', 'data'], ['6', 'low'], ['6', 'high'], ['m1', 'data'], ['R', 'data'], ['Z', 'output']];
const forcedOf = (model, { join, registeredLoop }) => {
  const forced = withBranch(withBranch(model, { from: '6', fromPort: 'low', copyOf: '3', newId: 'm1' }), { from: '6', fromPort: 'high', copyOf: '3', newId: 'R' });
  const entryStatus = defaultVariable(templates.AnomalyDetectorZScoreNodeModel.nodeModel, 'm1', 'executionStatus');
  const loop = loopNode({
    id: 'L',
    registered: registeredLoop,
    properties: { condition: `${varRef(entryStatus)} == "SUCCESS"`, maxIterations: 1, onLimit: 'stop-with-warning' },
    x: 900,
    y: 0,
    width: 400,
    height: 240,
  });
  // m1 becomes a member of the loop: its position is relative to the loop box, and the loop box comes before it.
  const nodes = [];
  for (const node of forced.nodes) {
    if (node.id === 'm1') {
      const inLoop = JSON.parse(JSON.stringify(node));
      inLoop.parentId = 'L';
      inLoop.position = { x: 40, y: 60 };
      delete inLoop.positionAbsolute;
      nodes.push(loop, inLoop);
    } else {
      nodes.push(node);
    }
  }
  nodes.push(workflowNode({ id: 'Z', template: join, properties: JOIN_PROPERTIES, x: 1500, y: 100 }));
  return { ...forced, nodes, edges: [...forced.edges, edge('m1', 'data', 'Z', 'left'), edge('R', 'data', 'Z', 'right')] };
};

// The platform's rejection texts: the partial-run rules (PartialRunRequestValidator) and the checks of the cached
// outputs (CachedOutputLocationChecker). A list is written the way Kotlin prints one: `[a, b]`; the platform sorts the
// ids of one message.
const list = (ids) => `[${ids.join(', ')}]`;
const RULE = {
  notANode: (target) => `Target '${target}' is not a node of the workflow`,
  unknownCached: (ids) => `Cached output(s) for ${list(ids)} do not belong to a node of the workflow`,
  noReusableResult: (ids) => `Cached output(s) of node(s) ${list(ids)} contain no reusable result`,
  targetHasOutput: (target) => `Target '${target}' cannot run: it already has an output`,
  targetInLoop: (target, loop, members) =>
    `Target '${target}' cannot run: it is part of loop '${loop}', which runs fully, but node(s) ${list(members)} of it already have outputs`,
  cachedWithoutProvider: (node, ids) =>
    `Cached output of node '${node}' cannot be reused: its upstream node(s) ${list(ids)} have no reusable cached result`,
  // The provider runs again in this request: it is part of a loop the target needs (the id is the loop's), or a node
  // that has to run reads a source port of it that is not cached.
  loopRunsAgain: (node, loops) => `Cached output of node '${node}' cannot be reused: its upstream loop(s) ${list(loops)} run again`,
  portRerun: (node, ids) =>
    `Cached output of node '${node}' cannot be reused: its upstream node(s) ${list(ids)} run again, because a node that has to run reads a source port of them that is not cached`,
  downstreamHasOutput: (target, ids) => `Target '${target}' cannot run: node(s) ${list(ids)} downstream of it already have outputs`,
};
const OUTPUT = (node, port) => `Cached output '${port}' of node '${node}' `;
const NOT_YOURS = (node, port) => `${OUTPUT(node, port)}does not point to an output of one of your runs.`;
const BAD_LOCATION = (node, port) =>
  `${OUTPUT(node, port)}has an invalid location; expected '{remote}<workflowId>/<nodeId>/<executionFolder>/output.<port>.parquet' of this node and port.`;
const OBJECT_DATA = (node, port) => `${OUTPUT(node, port)}has object data, which only the '$variable' port may carry.`;
const NEITHER = (node, port) => `${OUTPUT(node, port)}has data that is neither a stored table location nor flow variables.`;
const FAILED_RESULT = (node, port) => `${OUTPUT(node, port)}is the result of a failed node and cannot be reused.`;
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
  const fork = fullRun(t, forkOf(workflowModel(runId, owner, 'partial-fork-full')), FORK_OUTPUTS, 'fork');

  // The same for the star, which has a node after each port of node 6: 6.low -> 8 and 6.high -> 9.
  const star = fullRun(t, starOf(workflowModel(runId, owner, 'partial-star-full')), STAR_OUTPUTS, 'star');

  // The same for the diamond, in which node J reads two providers. Column Join and Text Normalizer belong to the same
  // worker as the fixture nodes; when it does not serve them the checks on the diamond are skipped, not failed.
  const join = registeredNode(t, JOIN_NODE, 'ColumnJoin');
  const normalizer = registeredNode(t, NORMALIZER_NODE, 'TextNormalizer');
  let diamond;
  if (join && normalizer) {
    diamond = fullRun(t, diamondOf({ runId, tenant: owner, label: 'partial-diamond-full', join, normalizer }), DIAMOND_OUTPUTS, 'diamond');
  } else {
    console.warn(`SKIP: ${JOIN_NODE} or ${NORMALIZER_NODE} is not registered: the checks on a node with two providers do not run`);
  }

  // The same for the two splitters that feed two joins (it needs Column Join only).
  let twin;
  if (join) {
    twin = fullRun(t, twinOf(workflowModel(runId, owner, 'partial-twin-full'), join), TWIN_OUTPUTS, 'twin');
  } else {
    console.warn(`SKIP: ${JOIN_NODE} is not registered: the checks on two splitters that feed two joins do not run`);
  }

  // The same for a loop workflow, one iteration: seed -> [L: score] -> after. It has no stored output for L itself.
  const loopModel = cheapLimitLoop({ runId, tenant: owner, label: 'partial-loop-full', templates, registeredLoop }, 1);
  const loop = fullRun(t, loopModel, LOOP_OUTPUTS, 'loop');

  // The same for the loop with two members, one iteration: seed -> [L: score -> second] -> after -> below, seed -> side.
  const loop2Model = twoMemberLoop({ runId, tenant: owner, label: 'partial-loop2-full', templates, registeredLoop }, 1);
  const loop2 = fullRun(t, loop2Model, LOOP2_OUTPUTS, 'loop2');

  // The same for two loops in a row, one iteration each: seed -> [L1: a1] -> [L2: b1] -> after.
  const serial = fullRun(t, serialLoops({ runId, tenant: owner, label: 'partial-serial-full', templates, registeredLoop }), SERIAL_OUTPUTS, 'serial');

  // The same for the splitter that feeds a loop member and a plain node, both read by a join (it needs Column Join).
  let forced;
  if (join) {
    forced = fullRun(t, forcedOf(workflowModel(runId, owner, 'partial-forced-full'), { join, registeredLoop }), FORCED_OUTPUTS, 'forced');
  } else {
    console.warn(`SKIP: ${JOIN_NODE} is not registered: the checks on a loop member that reads a splitter do not run`);
  }

  return { runId, owner, other, workflowId, final, full, outputs: mapOf(full), registeredLoop, fork, star, join, normalizer, diamond, twin, loop, loop2, serial, forced };
}

/** The registered node data of `nodeModel` (found in the palette by searching for `query`), or undefined when it is not registered. */
function registeredNode(client, nodeModel, query) {
  if (missingNodes(client, [nodeModel]).length > 0) {
    return undefined;
  }
  const found = flattenTree(safeJson(client.get(A, `${NE}/search?query=${encodeURIComponent(query)}`).body)).find((i) => i.id === nodeModel);
  return found ? found.nodeInfo : undefined;
}

/**
 * Starts `model` as a full run and waits until it is FINISHED with a stored output for every `[node, port]` pair of
 * `outputs`: those outputs are the cache that the partial requests send. Fails the setup when it does not get there.
 */
function fullRun(client, model, outputs, label) {
  const res = client.post(A, WF, model, { endpoint: `partial_setup_${label}` });
  const workflowId = res.status === 200 ? (safeJson(res.body) || {}).workflowId : undefined;
  if (!workflowId) {
    fail(`the ${label} workflow did not start: ${res.status} ${res.body}`);
  }
  const stored = (r) => outputs.every(([node, port]) => referenceOf(r, node, port) !== undefined);
  const record = waitForRecord(client, workflowId, (r) => r.status === 'FINISHED' && stored(r), 60);
  if (!record || !stored(record)) {
    fail(`the ${label} run ${workflowId} did not finish with outputs for ${outputs.map(([node, port]) => `${node}/${port}`).join(', ')}`);
  }
  return { workflowId, final: record.status, record, outputs: mapOf(record) };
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
 * A rejected request (`expectRejected`, titled "Invalid workflow") that also created no run: the owner's run count is
 * what it was `before` the request. An accepted run that is still starting would show up as an extra row, so take
 * `before` once the earlier accepted runs have ended.
 */
function expectRefused(client, res, label, messages, before) {
  const p = expectRejected(res, label, 'Invalid workflow', messages);
  const after = runCount(client);
  check(null, { [`${label}: no run row was created`]: () => unchanged(before, after) });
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
    diamondWf: (label) => diamondOf({ runId: d.runId, tenant: d.owner, label: `partial-diamond-${label}`, join: d.join, normalizer: d.normalizer }),
    twinWf: (label) => twinOf(workflowModel(d.runId, d.owner, `partial-twin-${label}`), d.join),
    loopBase: (label) => ({ runId: d.runId, tenant: d.owner, label: `partial-loop-${label}`, templates, registeredLoop: d.registeredLoop }),
    loop2Wf: (label) => twoMemberLoop({ runId: d.runId, tenant: d.owner, label: `partial-loop2-${label}`, templates, registeredLoop: d.registeredLoop }, 1),
    serialWf: (label) => serialLoops({ runId: d.runId, tenant: d.owner, label: `partial-serial-${label}`, templates, registeredLoop: d.registeredLoop }),
    forcedWf: (label) => forcedOf(workflowModel(d.runId, d.owner, `partial-forced-${label}`), { join: d.join, registeredLoop: d.registeredLoop }),
  };

  const setupChecks = {
    'setup: the full run reached FINISHED': (x) => x.final === 'FINISHED',
    'setup: the full run stored outputs for nodes 2, 3 and 6': (x) => FIXTURE_OUTPUTS.every(([node, port]) => referenceOf(x.full, node, port) !== undefined),
    'setup: the loop run reached FINISHED and stored outputs for seed, score and after': (x) =>
      x.loop.final === 'FINISHED' && LOOP_OUTPUTS.every(([node, port]) => referenceOf(x.loop.record, node, port) !== undefined),
    'setup: the stored references of both runs are under the id of the run that wrote them': (x) =>
      FIXTURE_OUTPUTS.every(([node, port]) => storedUnder(referenceOf(x.full, node, port), x.workflowId)) &&
      LOOP_OUTPUTS.every(([node, port]) => storedUnder(referenceOf(x.loop.record, node, port), x.loop.workflowId)),
    'setup: the fork run reached FINISHED and stored outputs for nodes 2, 3, 6 and 7, each under its own id': (x) =>
      x.fork.final === 'FINISHED' && x.fork.workflowId !== x.workflowId && FORK_OUTPUTS.every(([node, port]) => storedUnder(referenceOf(x.fork.record, node, port), x.fork.workflowId)),
    'setup: the star run reached FINISHED and stored outputs for nodes 2, 3, 6, 8 and 9, each under its own id': (x) =>
      x.star.final === 'FINISHED' && x.star.workflowId !== x.workflowId && x.star.workflowId !== x.fork.workflowId && STAR_OUTPUTS.every(([node, port]) => storedUnder(referenceOf(x.star.record, node, port), x.star.workflowId)),
    'setup: the cached seed of the loop run carries its own flow variable (SUCCESS)': (x) => portData(x.loop.outputs, 'seed', '$variable') !== undefined && portData(x.loop.outputs, 'seed', '$variable')[SEED_STATUS] === 'SUCCESS',
    'setup: the two-member loop run reached FINISHED and stored outputs for seed, score, second, after, below and side, each under its own id': (x) =>
      x.loop2.final === 'FINISHED' && x.loop2.workflowId !== x.loop.workflowId && LOOP2_OUTPUTS.every(([node, port]) => storedUnder(referenceOf(x.loop2.record, node, port), x.loop2.workflowId)),
    'setup: the serial-loops run reached FINISHED and stored outputs for seed, a1, b1 and after, each under its own id': (x) =>
      x.serial.final === 'FINISHED' && x.serial.workflowId !== x.loop2.workflowId && SERIAL_OUTPUTS.every(([node, port]) => storedUnder(referenceOf(x.serial.record, node, port), x.serial.workflowId)),
  };
  if (d.diamond) {
    setupChecks['setup: the diamond run reached FINISHED and stored outputs for nodes 2, 3, 7, J and K, each under its own id'] = (x) =>
      x.diamond.final === 'FINISHED' && x.diamond.workflowId !== x.star.workflowId && DIAMOND_OUTPUTS.every(([node, port]) => storedUnder(referenceOf(x.diamond.record, node, port), x.diamond.workflowId));
  }
  if (d.twin) {
    setupChecks['setup: the twin-splitter run reached FINISHED and stored outputs for nodes 2, 3, 6, 7, lowJoin and highJoin (both ports of 6 and 7), each under its own id'] = (x) =>
      x.twin.final === 'FINISHED' && x.twin.workflowId !== x.star.workflowId && TWIN_OUTPUTS.every(([node, port]) => storedUnder(referenceOf(x.twin.record, node, port), x.twin.workflowId));
  }
  if (d.forced) {
    setupChecks['setup: the forced-re-run run reached FINISHED and stored outputs for nodes 2, 3, 6 (both ports), m1, R and Z, each under its own id'] = (x) =>
      x.forced.final === 'FINISHED' && x.forced.workflowId !== x.star.workflowId && FORCED_OUTPUTS.every(([node, port]) => storedUnder(referenceOf(x.forced.record, node, port), x.forced.workflowId));
  }
  check(d, setupChecks);

  const first = happyPaths(ctx);
  workflowTypes(ctx, first);
  unrelatedCachedNode(ctx);
  cachedPorts(ctx);
  diamondRules(ctx);
  rejections(ctx);
  locationRules(ctx);
  bodyRules(ctx);
  tenancy(ctx, first);
  loopRules(ctx);
  rerunRules(ctx);
  flowVariables(ctx);
  stopping(ctx);
  typeScan(ctx);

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

/** Valid requests start an IPartialWorkflow run the owner alone can read; a reused node keeps what an earlier run stored. */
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
    'the partial run is recorded with workflowType IPartialWorkflow, owned by the caller': (r) => !!r && r.workflowType === 'IPartialWorkflow' && r.ownedBy === d.owner,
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

  // Target 6 with only node 2 cached: 2 is reused, node 3 (not cached) runs in the same run, then the target.
  const partial = startPartial(t, wf('p'), '6', cacheOf(d.outputs, ['2']));
  const partialId = idOf(partial);
  check(partial, { 'a partial cache (only the first ancestor) is accepted (200)': (r) => r.status === 200 && !!partialId });
  if (partialId) {
    const label = 'target 6 with only node 2 cached';
    const rec = awaitRun(t, partialId, (r) => referenceOf(r, '6', 'low') !== undefined && referenceOf(r, '6', 'high') !== undefined);
    check(rec, {
      [`${label}: the run is FINISHED at 100% and nodes 2, 3 and 6 are SUCCESS`]: (r) =>
        !!r && r.status === 'FINISHED' && r.progressPercentage === 100 && ['2', '3', '6'].every((node) => nodeState(r, node).status === 'SUCCESS'),
    });
    expectStored(label, rec, partialId, earlier, { reused: [['2', 'data']], written: [['3', 'data'], ['6', 'low'], ['6', 'high']] });
    // The outputs of the nodes that ran are read with the id of the partial run, by its owner only, and are the tables of the full run.
    expectReadableOutputs({ d, t, o }, partialId, label, [['3', 'data'], ['6', 'low'], ['6', 'high']]);
    expectSameTable(t, partialId, d.workflowId, label, [['3', 'data'], ['6', 'low'], ['6', 'high']]);
  }

  // A cached ancestor that lacks the port the next node reads cannot be reused: it runs again, and its new output is stored.
  const lacking = startPartial(t, wf('f'), '3', withoutPort(cacheOf(d.outputs, ['2']), '2', 'data'));
  const lackingId = idOf(lacking);
  check(lacking, { 'a cached ancestor without the port the target reads is accepted (200)': (r) => r.status === 200 && !!lackingId });
  if (lackingId) {
    const label = 'target 3 with node 2 cached without its data port';
    const rec = awaitRun(t, lackingId, (r) => referenceOf(r, '3') !== undefined);
    check(rec, {
      [`${label}: the run is FINISHED at 100% and nodes 2 and 3 are SUCCESS`]: (r) =>
        !!r && r.status === 'FINISHED' && r.progressPercentage === 100 && nodeState(r, '2').status === 'SUCCESS' && nodeState(r, '3').status === 'SUCCESS',
      [`${label}: the node after the target is NOT_REQUESTED`]: (r) => nodeState(r, '6').status === 'NOT_REQUESTED',
    });
    expectStored(label, rec, lackingId, earlier, { written: [['2', 'data'], ['3', 'data']] });
  }

  // An empty cache is valid for a target with ancestors: they run in the same run, in dependency order.
  const third = startPartial(t, wf('c'), '3', {});
  const thirdId = idOf(third);
  check(third, { 'an empty nodeToOutputsMap is accepted (200)': (r) => r.status === 200 && !!thirdId });
  if (thirdId) {
    const label = 'target 3 with an empty cache';
    const rec = awaitRun(t, thirdId, (r) => referenceOf(r, '3') !== undefined);
    check(rec, {
      'with an empty cache the run is recorded with workflowType IPartialWorkflow, owned by the caller': (r) => !!r && r.workflowType === 'IPartialWorkflow' && r.ownedBy === d.owner,
      'with an empty cache the ancestor and the target run (SUCCESS) and the run is FINISHED at 100%': (r) => !!r && r.status === 'FINISHED' && r.progressPercentage === 100 && nodeState(r, '2').status === 'SUCCESS' && nodeState(r, '3').status === 'SUCCESS',
      'with an empty cache the node after the target is NOT_REQUESTED and has no output': (r) => nodeState(r, '6').status === 'NOT_REQUESTED' && mapOf(r)['6'] === undefined,
    });
    expectStored(label, rec, thirdId, earlier, { written: [['2', 'data'], ['3', 'data']] });
    // The output of the ancestor that ran is read with the id of the partial run like the output of the target.
    expectReadableOutputs({ d, t, o }, thirdId, label, [['2', 'data'], ['3', 'data']]);
    expectSameTable(t, thirdId, d.workflowId, label, [['2', 'data'], ['3', 'data']]);
  }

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

/** The first page of the owner's runs of one workflow type, through the RSQL filter of the run list. */
function runsOfType(client, type) {
  const res = client.get(A, `${R}?filter=${encodeURIComponent(`workflowType=="${type}"`)}&size=500`, { endpoint: 'partial_runs_by_type' });
  return { res, runs: pageContent(safeJson(res.body)) };
}

/**
 * The type a run is recorded with: a partial run is IPartialWorkflow, a full run is IContinuumWorkflow (its own, for
 * every kind of full run the setup started). The run list filters on it, so a client can tell them apart; the former
 * name PartialWorkflow is gone. Another tenant's list holds none of the owner's runs of either type.
 */
function workflowTypes({ d, t, o }, first) {
  const fullRecords = [d.full, d.fork.record, d.star.record, d.loop.record, d.loop2.record, d.serial.record]
    .concat(d.diamond ? [d.diamond.record] : [])
    .concat(d.twin ? [d.twin.record] : [])
    .concat(d.forced ? [d.forced.record] : []);
  const fullDetail = safeJson(t.get(A, RUN_PATH(d.workflowId), { endpoint: 'partial_run_type' }).body) || {};
  check(fullDetail, {
    'a full run is recorded with workflowType IContinuumWorkflow': (r) => r.workflowType === 'IContinuumWorkflow' && r.ownedBy === d.owner,
    'every full run of the setup (chain, fork, star, loops, joins) is recorded with workflowType IContinuumWorkflow': () =>
      fullRecords.length >= 6 && fullRecords.every((r) => !!r && r.workflowType === 'IContinuumWorkflow'),
  });
  if (!first) {
    return;
  }
  const partialDetail = safeJson(t.get(A, RUN_PATH(first.id), { endpoint: 'partial_run_type' }).body) || {};
  check(partialDetail, {
    'the detail of a partial run says workflowType IPartialWorkflow': (r) => r.workflowId === first.id && r.workflowType === 'IPartialWorkflow',
    'a partial run and a full run have different workflow types': (r) => r.workflowType !== fullDetail.workflowType,
  });

  const partials = runsOfType(t, 'IPartialWorkflow');
  check(partials.res, {
    'the run list filtered on workflowType IPartialWorkflow is 200': (r) => r.status === 200,
    'that list holds the partial run': () => partials.runs.some((r) => r.workflowId === first.id),
    'that list holds partial runs only: every one is IPartialWorkflow and the full run is not in it': () =>
      partials.runs.length > 0 && partials.runs.every((r) => r.workflowType === 'IPartialWorkflow') && !partials.runs.some((r) => r.workflowId === d.workflowId),
  });
  const fulls = runsOfType(t, 'IContinuumWorkflow');
  check(fulls.res, {
    'the run list filtered on workflowType IContinuumWorkflow is 200': (r) => r.status === 200,
    'that list holds the full run': () => fulls.runs.some((r) => r.workflowId === d.workflowId),
    'that list holds full runs only: every one is IContinuumWorkflow and the partial run is not in it': () =>
      fulls.runs.length > 0 && fulls.runs.every((r) => r.workflowType === 'IContinuumWorkflow') && !fulls.runs.some((r) => r.workflowId === first.id),
  });
  const former = runsOfType(t, 'PartialWorkflow');
  check(former.res, {
    'no run is recorded with the former type name PartialWorkflow (200, an empty list)': (r) => r.status === 200 && former.runs.length === 0,
  });
  // Paired with the owner lists above: another tenant's list of either type holds none of the owner's runs.
  const otherPartials = runsOfType(o, 'IPartialWorkflow');
  const otherFulls = runsOfType(o, 'IContinuumWorkflow');
  check(otherPartials.res, {
    'another tenant\'s list of partial runs does not hold the owner\'s partial run': (r) => r.status === 200 && !otherPartials.runs.some((x) => x.workflowId === first.id),
    'another tenant\'s list of full runs does not hold the owner\'s full run': () => otherFulls.res.status === 200 && !otherFulls.runs.some((x) => x.workflowId === d.workflowId),
  });
}

/** Every run the owner has, once all the sections above ran, has one of the two types: nothing is left under another name. */
function typeScan({ t }) {
  const res = t.get(A, `${R}?size=500`, { endpoint: 'partial_runs_all' });
  const body = safeJson(res.body) || {};
  const runs = pageContent(body);
  const types = new Set(runs.map((r) => r.workflowType));
  check(res, {
    'the owner\'s whole list of runs was read in one page': (r) => r.status === 200 && !!body.page && runs.length === body.page.totalElements,
    'every run the owner has is IContinuumWorkflow or IPartialWorkflow, and both kinds exist': () => runs.every((r) => r.workflowType === 'IContinuumWorkflow' || r.workflowType === 'IPartialWorkflow') && types.has('IContinuumWorkflow') && types.has('IPartialWorkflow'),
  });
}

/** A page (5 rows) of one output of a node (the port `data` unless told otherwise), as `client`: the read that the documentation describes. */
function readOutput(client, workflowId, node, port = 'data') {
  return client.get(A, outputPath(workflowId, { nodeId: node, outputId: port }, 0, 5), { endpoint: 'partial_output_read' });
}

/** The number of rows in the page that `readOutput` got, or -1 when it was not a 200 page. */
function rowsOf(res) {
  const page = res.status === 200 ? safeJson(res.body) : undefined;
  return page && Array.isArray(page.data) ? page.data.length : -1;
}

/**
 * The outputs that a partial run stored for the nodes that ran (`[node, port]` pairs) are read with the id of that run:
 * 200 and a page of the 5 rows asked for for its owner, 404 for another tenant (the pair of reads is the isolation check).
 */
function expectReadableOutputs({ d, t, o }, runId, label, ports) {
  for (const [node, port] of ports) {
    const res = readOutput(t, runId, node, port);
    check(res, {
      [`${label}: output ${node}/${port} is read with the id of the partial run (200)`]: (r) => r.status === 200,
      [`${label}: the page of output ${node}/${port} holds the 5 rows asked for`]: () => rowsOf(res) === 5,
    });
    expectHidden(readOutput(o, runId, node, port), `${label}: output ${node}/${port} read with the id of the partial run`, d.other);
  }
}

/**
 * A partial run holds the table that the full run it was cut from holds: the page of every output that ran (`[node,
 * port]` pairs), read with the id of the partial run, equals the page of the same output of the original run. The tables
 * of the fixture workflows are deterministic.
 */
function expectSameTable(client, runId, originalId, label, ports) {
  for (const [node, port] of ports) {
    const mine = readOutput(client, runId, node, port);
    const theirs = readOutput(client, originalId, node, port);
    check(null, {
      [`${label}: output ${node}/${port} is the same table as in the original run`]: () =>
        mine.status === 200 && theirs.status === 200 && sameJson(safeJson(mine.body), safeJson(theirs.body)),
    });
  }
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
 * A node that the target neither needs nor feeds can keep a cached output, provided its own provider is cached too (node
 * 7 is cached together with node 2). The partial run does not touch it: it is NOT_REQUESTED, its record entry stays what
 * the original run stored, and, like any reused output, it is read with the id of the run that produced it. In the fork
 * of the fixture chain (2 -> 3 -> 6 and 2 -> 7) node 7 is such a node for the target 3.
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

/**
 * The cache is read port by port. In the star (2 -> 3 -> 6, 6.low -> 8 and 6.high -> 9; 8 and 9 are copies of 3) node 8
 * reads the port `low` of node 6 and node 9 reads `high`: a cached node needs its provider cached on the port it reads,
 * and a cached provider is only reused when it has the ports that the nodes which run read.
 */
function cachedPorts({ d, t, o, wf }) {
  const original = { id: d.star.workflowId, map: d.star.outputs };
  const star = (label) => starOf(wf(label));
  const sent = (...ids) => cacheOf(d.star.outputs, ids);
  const before = runCount(t);

  // Node 9 is cached, but node 6 is cached without the port `high` that 9 reads: 9 cannot be reused.
  const otherPort = startPartial(t, star('star-rule'), '8', withoutPort(sent('2', '3', '6', '9'), '6', 'high'), 'partial_ports_rule');
  expectRejected(otherPort, 'a cached node whose provider is cached on the other port only', 'Invalid workflow', [RULE.cachedWithoutProvider('9', ['6'])]);
  const afterRejected = runCount(t);
  check(null, { 'the rejected request on the star left no run behind': () => unchanged(before, afterRejected) });

  // Target 8 reads `low`. Node 9 reads `high` of the same node 6, and 6 has both ports: 9 keeps its cached output.
  const keep = 'a cached node that reads the other port of a reused provider';
  const kept = startPartial(t, star('star-keep'), '8', sent('2', '3', '6', '9'), 'partial_ports_start');
  const keptId = idOf(kept);
  check(kept, { [`${keep}: the partial request is accepted (200)`]: (r) => r.status === 200 && !!keptId });
  if (keptId) {
    const rec = awaitRun(t, keptId, (r) => referenceOf(r, '8') !== undefined);
    check(rec, {
      [`${keep}: the run is FINISHED at 100% and the target and the reused nodes 2, 3 and 6 are SUCCESS`]: (r) =>
        !!r && r.status === 'FINISHED' && r.progressPercentage === 100 && ['2', '3', '6', '8'].every((node) => nodeState(r, node).status === 'SUCCESS'),
      [`${keep}: node 9 is NOT_REQUESTED: the run does not touch it`]: (r) => nodeState(r, '9').status === 'NOT_REQUESTED',
    });
    expectStored(keep, rec, keptId, original, { reused: [['2', 'data'], ['3', 'data'], ['6', 'low'], ['6', 'high'], ['9', 'data']], written: [['8', 'data']] });
  }

  // Target 8 reads `low`, which the cached node 6 lacks (it holds `high` only): 6 runs again, 2 and 3 are reused.
  const lacking = 'a cached provider without the port the target reads';
  const lackingRes = startPartial(t, star('star-lacking'), '8', withoutPort(sent('2', '3', '6'), '6', 'low'), 'partial_ports_start');
  const lackingId = idOf(lackingRes);
  check(lackingRes, { [`${lacking}: the partial request is accepted (200)`]: (r) => r.status === 200 && !!lackingId });
  if (lackingId) {
    const rec = awaitRun(t, lackingId, (r) => referenceOf(r, '8') !== undefined);
    check(rec, {
      [`${lacking}: the run is FINISHED at 100% and nodes 2, 3, 6 and the target are SUCCESS`]: (r) =>
        !!r && r.status === 'FINISHED' && r.progressPercentage === 100 && ['2', '3', '6', '8'].every((node) => nodeState(r, node).status === 'SUCCESS'),
      [`${lacking}: node 9 is NOT_REQUESTED and, not cached, has no output`]: (r) => nodeState(r, '9').status === 'NOT_REQUESTED' && mapOf(r)['9'] === undefined,
    });
    expectStored(lacking, rec, lackingId, original, { reused: [['2', 'data'], ['3', 'data']], written: [['6', 'low'], ['6', 'high'], ['8', 'data']] });
  }

  // Target 9 with an empty cache: every ancestor runs, and node 8 next to the target is not requested.
  const empty = 'a target on the second port of a node, with an empty cache';
  const emptyRes = startPartial(t, star('star-empty'), '9', {}, 'partial_ports_start');
  const emptyId = idOf(emptyRes);
  check(emptyRes, { [`${empty}: the partial request is accepted (200)`]: (r) => r.status === 200 && !!emptyId });
  if (emptyId) {
    const rec = awaitRun(t, emptyId, (r) => referenceOf(r, '9') !== undefined);
    check(rec, {
      [`${empty}: the run is FINISHED at 100% and nodes 2, 3, 6 and the target are SUCCESS`]: (r) =>
        !!r && r.status === 'FINISHED' && r.progressPercentage === 100 && ['2', '3', '6', '9'].every((node) => nodeState(r, node).status === 'SUCCESS'),
      [`${empty}: node 8 is NOT_REQUESTED and has no output`]: (r) => nodeState(r, '8').status === 'NOT_REQUESTED' && mapOf(r)['8'] === undefined,
    });
    expectStored(empty, rec, emptyId, original, { written: [['2', 'data'], ['3', 'data'], ['6', 'low'], ['6', 'high'], ['9', 'data']] });
    expectReadableOutputs({ d, t, o }, emptyId, empty, [['6', 'low'], ['6', 'high'], ['9', 'data']]);
    expectSameTable(t, emptyId, d.star.workflowId, empty, [['6', 'low'], ['6', 'high'], ['9', 'data']]);
  }
}

/**
 * A node with two providers. In the diamond (2 -> 3 and 2 -> 7, 3.data -> J.left and 7.data -> J.right, J.output -> K)
 * the node J is cached only together with both of its providers, each with a result on the port that J reads. A branch
 * that is not cached runs in the same run, J runs once both providers have their output, and the tables the partial run
 * holds are those of the full run.
 */
function diamondRules({ d, t, o, diamondWf }) {
  if (!d.diamond) {
    return;
  }
  const original = { id: d.diamond.workflowId, map: d.diamond.outputs };
  const sent = (...ids) => cacheOf(d.diamond.outputs, ids);
  const before = runCount(t);

  // J was computed from both providers, so reusing it needs both of them: the message names the one that is missing.
  const rejected = [
    ['a cached node with one of its two providers not cached', 'K', sent('2', '3', 'J'), [RULE.cachedWithoutProvider('J', ['7'])]],
    // Both providers are missing: one message for J names them both.
    ['a cached node with both of its two providers not cached', 'K', sent('2', 'J'), [RULE.cachedWithoutProvider('J', ['3', '7'])]],
    [
      'a cached node with one of its two providers cached without the port it reads',
      'K',
      withoutPort(sent('2', '3', '7', 'J'), '7', 'data'),
      [RULE.cachedWithoutProvider('J', ['7'])],
    ],
    // J itself is consistent here: both of its providers are cached. Each of them lacks its own provider.
    [
      'a cached node whose two providers are cached without their own provider',
      'K',
      sent('3', '7', 'J'),
      [RULE.cachedWithoutProvider('3', ['2']), RULE.cachedWithoutProvider('7', ['2'])],
    ],
  ];
  rejected.forEach(([label, target, map, messages], i) => {
    expectRejected(startPartial(t, diamondWf(`rule-${i}`), target, map, 'partial_diamond_rule'), label, 'Invalid workflow', messages);
  });
  const afterRejected = runCount(t);
  check(null, { 'no rejected request on the diamond left a run behind': () => unchanged(before, afterRejected) });

  // Accepted: a branch that is not cached runs in the same run, and J runs once both of its providers have an output.
  const accepted = [
    {
      label: 'a target after a node with two providers, empty cache',
      name: 'empty',
      target: 'K',
      cached: [],
      reused: [],
      written: [['2', 'data'], ['3', 'data'], ['7', 'data'], ['J', 'output'], ['K', 'data']],
    },
    {
      label: 'a target after a node with two providers, one of the two branches cached',
      name: 'branch',
      target: 'K',
      cached: ['2', '3'],
      reused: [['2', 'data'], ['3', 'data']],
      written: [['7', 'data'], ['J', 'output'], ['K', 'data']],
    },
    {
      label: 'a target after a node with two providers, that node cached with both of them',
      name: 'joined',
      target: 'K',
      cached: ['2', '3', '7', 'J'],
      reused: [['2', 'data'], ['3', 'data'], ['7', 'data'], ['J', 'output']],
      written: [['K', 'data']],
    },
    {
      label: 'a node with two providers as the target, one of the two branches cached',
      name: 'target',
      target: 'J',
      cached: ['2', '3'],
      reused: [['2', 'data'], ['3', 'data']],
      written: [['7', 'data'], ['J', 'output']],
      notRequested: ['K'],
    },
  ];
  for (const { label, name, target, cached, reused, written, notRequested = [] } of accepted) {
    const res = startPartial(t, diamondWf(name), target, sent(...cached), 'partial_diamond_start');
    const id = idOf(res);
    check(res, { [`${label} is accepted (200)`]: (r) => r.status === 200 && !!id });
    if (!id) {
      continue;
    }
    // The run has ended its work when the last node that has to run has stored its output.
    const [lastNode, lastPort] = written[written.length - 1];
    const record = awaitRun(t, id, (r) => referenceOf(r, lastNode, lastPort) !== undefined);
    const checks = {
      [`${label}: the run is FINISHED at 100% and the nodes that ran and the reused nodes are SUCCESS`]: (r) =>
        !!r && r.status === 'FINISHED' && r.progressPercentage === 100 && [...reused, ...written].every(([node]) => nodeState(r, node).status === 'SUCCESS'),
    };
    if (notRequested.length > 0) {
      checks[`${label}: the node after the target is NOT_REQUESTED and has no output`] = (r) =>
        notRequested.every((node) => nodeState(r, node).status === 'NOT_REQUESTED' && mapOf(r)[node] === undefined);
    }
    check(record, checks);
    expectStored(label, record, id, original, { reused, written });
    // What ran is read with the id of the partial run, by its owner only, and is the table the full run computed.
    expectReadableOutputs({ d, t, o }, id, label, written);
    expectSameTable(t, id, original.id, label, written);
  }
}

/** The rules of the request, each broken on its own: 400 with the rule's exact message, and no run left behind. */
function rejections({ d, t, wf }) {
  const before = runCount(t);
  const sent = (...ids) => cacheOf(d.outputs, ids);
  const forked = (...ids) => cacheOf(d.fork.outputs, ids);
  // The entry of node 2 holds a failed `data` port and nothing else: no reusable result at all.
  const onlyFailed = (outputs) => withoutPort(withPortStatus(outputs, '2', 'data', 'FAILED'), '2', '$variable');

  const cases = [
    ['the target already has an output', wf('r1'), '3', sent('2', '3'), [RULE.targetHasOutput('3')]],
    ['a node downstream of the target has an output', wf('r2'), '3', sent('2', '6'), [RULE.downstreamHasOutput('3', ['6'])]],
    ['an unknown target node', wf('r3'), 'nope', {}, [RULE.notANode('nope')]],
    ['an unknown cached node', wf('r4'), '3', { ghost: sent('2')['2'] }, [RULE.unknownCached(['ghost'])]],
    // A cached node was computed from its providers: reusing it while one of them would run again is inconsistent, so
    // it is rejected. Every provider (the node an edge into it comes from) must be cached with a reusable result on the
    // port that the edge reads: the node alone is not enough.
    ['a cached node whose provider is not cached', wf('r5'), '6', sent('3'), [RULE.cachedWithoutProvider('3', ['2'])]],
    [
      'a cached node whose provider is cached without the port it reads',
      wf('r7'),
      '6',
      withoutPort(sent('2', '3'), '2', 'data'),
      [RULE.cachedWithoutProvider('3', ['2'])],
    ],
    [
      'a cached node whose provider has a failed result on the port it reads',
      wf('r8'),
      '6',
      withPortStatus(sent('2', '3'), '2', 'data', 'FAILED'),
      [RULE.cachedWithoutProvider('3', ['2'])],
    ],
    [
      'a cached node whose provider has only a failed result',
      wf('r9'),
      '6',
      onlyFailed(sent('2', '3')),
      [RULE.noReusableResult(['2']), RULE.cachedWithoutProvider('3', ['2'])],
    ],
    // Every cached node is checked, also one that is no ancestor of the target; the provider named is the direct one.
    ['a cached node of another branch whose provider is not cached', forkOf(wf('r10')), '3', forked('7'), [RULE.cachedWithoutProvider('7', ['2'])]],
    [
      'two cached nodes whose provider is not cached',
      forkOf(wf('r11')),
      '6',
      forked('3', '7'),
      [RULE.cachedWithoutProvider('3', ['2']), RULE.cachedWithoutProvider('7', ['2'])],
    ],
    [
      'a cached node below a gap in the cache (its direct provider is not cached, the node above that one is)',
      forkOf(wf('r12')),
      '7',
      forked('2', '6'),
      [RULE.cachedWithoutProvider('6', ['3'])],
    ],
  ];
  for (const [label, workflow, target, map, messages] of cases) {
    expectRejected(startPartial(t, workflow, target, map, 'partial_rule'), label, 'Invalid workflow', messages);
  }

  // The rules are reported before the locations are checked: a request that breaks a rule and also has an invalid
  // location is answered by the rule alone.
  const both = startPartial(t, wf('r6'), '3', withPortData(sent('2', '3'), '2', 'data', 'nowhere'), 'partial_rule');
  expectRejected(both, 'a request that breaks a rule and has an invalid location', 'Invalid workflow', [RULE.targetHasOutput('3')]);
  const inconsistent = startPartial(t, wf('r13'), '6', withPortData(sent('3'), '3', 'data', 'nowhere'), 'partial_rule');
  expectRejected(inconsistent, 'a cached node without its provider and with an invalid location', 'Invalid workflow', [RULE.cachedWithoutProvider('3', ['2'])]);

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
      [RULE.noReusableResult(['2'])],
    ],
    [
      'a $error port',
      { $error: entry({ data: 'boom', status: 'FAILED' }) },
      [RULE.noReusableResult(['2'])],
    ],
    // With a reusable port next to it the node has a reusable result, so the partial rules pass; the failed port itself
    // is then refused by the check of the cached outputs, which names the node.
    [
      'status FAILED on a table port next to a reusable port',
      { data: entry({ status: 'FAILED' }), $variable: JSON.parse(JSON.stringify(cache['2'].$variable)) },
      FAILED_RESULT('2', 'data'),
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

  // With an empty cache the other tenant sends nothing of the owner's and may run a partial run of their own: it is
  // theirs alone. Their reads are the pairing checks, the owner's reads of it the isolation checks.
  const ownerRuns = runCount(t);
  const otherRuns = runCount(o);
  const mine = startPartial(o, otherWf('t-empty'), '3', {}, 'partial_tenancy_empty');
  const mineId = idOf(mine);
  check(mine, { 'another tenant can start a partial run with an empty cache (200)': (r) => r.status === 200 && !!mineId });
  if (mineId) {
    const rec = awaitRun(o, mineId, (r) => referenceOf(r, '3') !== undefined);
    check(rec, {
      'a partial run with an empty cache is owned by the tenant who started it': (r) => !!r && r.workflowType === 'IPartialWorkflow' && r.ownedBy === d.other,
      'the partial run with an empty cache of the other tenant is FINISHED at 100% and its nodes 2 and 3 are SUCCESS': (r) =>
        !!r && r.status === 'FINISHED' && r.progressPercentage === 100 && nodeState(r, '2').status === 'SUCCESS' && nodeState(r, '3').status === 'SUCCESS',
    });
    const otherRunsAfter = runCount(o);
    const ownerRunsAfter = runCount(t);
    check(null, {
      'the accepted request of the other tenant added exactly one run to their list': () => otherRuns >= 0 && otherRunsAfter === otherRuns + 1,
      'the run of the other tenant is not in the list of the owner': () => unchanged(ownerRuns, ownerRunsAfter),
    });
    for (const node of ['2', '3']) {
      const read = readOutput(o, mineId, node);
      check(read, {
        [`the other tenant reads output ${node}/data of their own partial run (200)`]: (r) => r.status === 200,
        [`the page of output ${node}/data of the other tenant's partial run holds the 5 rows asked for`]: () => rowsOf(read) === 5,
      });
      expectHidden(readOutput(t, mineId, node), `output ${node}/data of the partial run of another tenant`, d.owner);
    }
    expectHidden(t.get(A, RUN_PATH(mineId), { endpoint: 'partial_run_owner_of_other' }), 'the record of the partial run of another tenant', d.owner);
  }
}

/**
 * A loop runs as one unit: the requests that would split it are rejected, the others run it completely, from whatever
 * is cached before it, or reuse it when every work member has a reusable cached output (the loop node needs no entry).
 * A cached member is judged like any cached node: its provider (the node before the loop) must be cached.
 */
function loopRules({ d, t, loopBase }) {
  const earlier = { id: d.loop.workflowId, map: d.loop.outputs };
  const model = (label) => cheapLimitLoop(loopBase(label), 1);
  const sent = (...ids) => cacheOf(d.loop.outputs, ids);
  const before = runCount(t);

  const rejected = [
    ['a loop member as the target while it already has an output', 'score', sent('seed', 'score'), [RULE.targetInLoop('score', 'L', ['score'])]],
    [
      'the node before the loop as the target while a member of the loop has an output',
      'seed',
      sent('score'),
      [RULE.downstreamHasOutput('seed', ['score'])],
    ],
    [
      'the node before the loop as the target while the node after the loop has an output',
      'seed',
      sent('after'),
      [RULE.downstreamHasOutput('seed', ['after'])],
    ],
    [
      'a loop member as the target while the node after the loop has an output',
      'score',
      sent('seed', 'after'),
      [RULE.downstreamHasOutput('score', ['after'])],
    ],
    [
      'the node before the loop as the target while it and a member of the loop have outputs',
      'seed',
      sent('seed', 'score'),
      [RULE.targetHasOutput('seed'), RULE.downstreamHasOutput('seed', ['score'])],
    ],
    // The loop is one unit: a cached member needs its provider, the node before the loop, cached on the port it reads.
    ['a loop member cached without the node before the loop', 'after', sent('score'), [RULE.cachedWithoutProvider('score', ['seed'])]],
    [
      'a loop member cached while the node before the loop is cached without its table port',
      'after',
      withoutPort(sent('seed', 'score'), 'seed', 'data'),
      [RULE.cachedWithoutProvider('score', ['seed'])],
    ],
  ];
  rejected.forEach(([label, target, map, messages], i) => {
    expectRejected(startPartial(t, model(`rule-${i}`), target, map, 'partial_loop_rule'), label, 'Invalid workflow', messages);
  });
  const afterRejected = runCount(t);
  check(null, { 'no rejected loop request left a run behind': () => unchanged(before, afterRejected) });

  // Accepted: a loop the target needs runs completely (it ends WARNING at its limit of one iteration, and the cached
  // output of a member is replaced by the new run's) unless every one of its work members has a reusable cached output:
  // then the loop is reused, nothing in it runs again, and it is SUCCESS. What follows a loop that holds the target or is
  // the target is not requested.
  const loopRan = (r) => nodeState(r, 'L').status === 'WARNING' && /limit of 1 iterations/.test(nodeState(r, 'L').message || '');
  const loopReused = (r) => nodeState(r, 'L').status === 'SUCCESS' && !/limit of/.test(nodeState(r, 'L').message || '');
  const accepted = [
    {
      label: 'a loop before the target, its only member cached (the loop is reused)',
      name: 'before-target',
      target: 'after',
      cached: ['seed', 'score'],
      reused: [['seed', 'data'], ['score', 'data']],
      written: [['after', 'data']],
      reusedLoop: true,
    },
    {
      label: 'a loop before the target, only the node before it cached',
      name: 'before-seed',
      target: 'after',
      cached: ['seed'],
      reused: [['seed', 'data']],
      written: [['score', 'data'], ['after', 'data']],
    },
    {
      label: 'a loop before the target, nothing cached',
      name: 'before-none',
      target: 'after',
      cached: [],
      reused: [],
      written: [['seed', 'data'], ['score', 'data'], ['after', 'data']],
    },
    {
      label: 'a target inside a loop',
      name: 'member-target',
      target: 'score',
      cached: ['seed'],
      reused: [['seed', 'data']],
      written: [['score', 'data']],
      notRequested: ['after'],
    },
    {
      label: 'the loop itself as the target',
      name: 'loop-target',
      target: 'L',
      cached: ['seed'],
      reused: [['seed', 'data']],
      written: [['score', 'data']],
      notRequested: ['after'],
    },
  ];
  for (const { label, name, target, cached, reused, written, notRequested = [], reusedLoop = false } of accepted) {
    const res = startPartial(t, model(name), target, sent(...cached), 'partial_loop_start');
    const id = idOf(res);
    check(res, { [`${label} is accepted (200)`]: (r) => r.status === 200 && !!id });
    if (!id) {
      continue;
    }
    // The run has ended its work when the last node that has to run has stored its output.
    const [lastNode, lastPort] = written[written.length - 1];
    const record = awaitRun(t, id, (r) => referenceOf(r, lastNode, lastPort) !== undefined);
    const checks = {
      [reusedLoop ? `${label}: the run is FINISHED at 100% and the loop was reused (SUCCESS, no iteration)` : `${label}: the run is FINISHED at 100% and the whole loop ran (WARNING at its limit)`]: (r) =>
        !!r && r.status === 'FINISHED' && r.progressPercentage === 100 && (reusedLoop ? loopReused(r) : loopRan(r)),
      [`${label}: the nodes that ran and the reused nodes are SUCCESS`]: (r) =>
        [...reused, ...written].every(([node]) => nodeState(r, node).status === 'SUCCESS'),
    };
    if (notRequested.length > 0) {
      checks[`${label}: the node after the loop is NOT_REQUESTED and has no output`] = (r) =>
        notRequested.every((node) => nodeState(r, node).status === 'NOT_REQUESTED' && mapOf(r)[node] === undefined);
    }
    check(record, checks);
    expectStored(label, record, id, earlier, { reused, written });
  }
}

/**
 * A cached node is reused only when nothing it reads from runs again in the same request. A request that sends the
 * cached output of a node and also makes one of that node's providers run again is refused before anything starts (400,
 * and no run is created), because the cached output was computed from data that the run replaces. A provider runs again
 * when a node that has to run reads a source port of it that is not cached (a node cached on one port only is executed
 * for the other), or when it is a member of a loop that the target needs and that is not reused (a loop runs completely
 * unless every one of its work members has a reusable cached output, in which case it is reused). A cached
 * provider that the target does not need does not run, so what reads it stays valid, and a cached member of a loop that
 * runs again is not reused at all (its output is replaced), so it is not judged. Shown on the star, the loop with two
 * members, two loops in a row, two splitters that feed two joins, and a splitter that feeds a loop member.
 */
function rerunRules(ctx) {
  starRerun(ctx);
  loopRerun(ctx);
  serialRerun(ctx);
  twinRerun(ctx);
  forcedRerun(ctx);
}

/**
 * One accepted request of the re-run rules. The run is FINISHED at 100%, the nodes in `success` (those that ran and the
 * reused ones the target needs) are SUCCESS, a loop in `loops` ran completely (WARNING at its limit of one iteration),
 * a loop in `reusedLoops` was reused (SUCCESS, no iteration), the nodes in `notRequested` are NOT_REQUESTED and those in
 * `absent` have no output. Stored outputs are checked as `expectStored` says (`reused`, `written`), the `readable` ones
 * are read with the id of the partial run (5 rows, the owner only), and each of `same` holds the table of the original
 * full run.
 */
function expectAccepted({ d, t, o }, spec) {
  const { label, workflow, original, target, map, reused, written, success, loops = [], reusedLoops = [], notRequested = [], absent = [], readable = [], same = [] } = spec;
  const res = startPartial(t, workflow, target, map, 'partial_rerun_start');
  const id = idOf(res);
  check(res, { [`${label}: the partial request is accepted (200)`]: (r) => r.status === 200 && !!id });
  if (!id) {
    return;
  }
  // The run has ended its work when the last node that has to run has stored its output.
  const [lastNode, lastPort] = written[written.length - 1];
  const record = awaitRun(t, id, (r) => referenceOf(r, lastNode, lastPort) !== undefined);
  const checks = {
    [`${label}: the run is FINISHED at 100% and the nodes that ran and the reused nodes are SUCCESS`]: (r) =>
      !!r && r.status === 'FINISHED' && r.progressPercentage === 100 && success.every((node) => nodeState(r, node).status === 'SUCCESS'),
  };
  if (loops.length > 0) {
    checks[`${label}: the loop ran completely (WARNING at its limit of 1 iterations)`] = (r) =>
      loops.every((loop) => nodeState(r, loop).status === 'WARNING' && /limit of 1 iterations/.test(nodeState(r, loop).message || ''));
  }
  if (reusedLoops.length > 0) {
    checks[`${label}: the loop was reused (SUCCESS, no iteration)`] = (r) =>
      reusedLoops.every((loop) => nodeState(r, loop).status === 'SUCCESS' && !/limit of/.test(nodeState(r, loop).message || ''));
  }
  if (notRequested.length > 0) {
    checks[`${label}: the nodes the target does not need are NOT_REQUESTED`] = (r) => notRequested.every((node) => nodeState(r, node).status === 'NOT_REQUESTED');
  }
  if (absent.length > 0) {
    checks[`${label}: a node that is not needed and was not cached has no output`] = (r) => absent.every((node) => mapOf(r)[node] === undefined);
  }
  check(record, checks);
  expectStored(label, record, id, original, { reused, written });
  if (readable.length > 0) {
    expectReadableOutputs({ d, t, o }, id, label, readable);
  }
  if (same.length > 0) {
    expectSameTable(t, id, original.id, label, same);
  }
}

/**
 * The star (2 -> 3 -> 6, 6.low -> 8, 6.high -> 9). Node 8 reads the port `low` of node 6 and node 9 reads `high`. A cached
 * node 6 that lacks the port the target reads runs again, and so what it feeds cannot be reused.
 */
function starRerun(ctx) {
  const { d, t, wf } = ctx;
  const original = { id: d.star.workflowId, map: d.star.outputs };
  const star = (label) => starOf(wf(`star-${label}`));
  const sent = (...ids) => cacheOf(d.star.outputs, ids);
  const before = runCount(t);

  // The target 9 reads `high`, which the cached node 6 lacks: 6 runs again. The cached node 8 reads `low` of that 6, so
  // its output was computed from the 6 that is replaced: refused, naming 8 and the node that runs again.
  expectRefused(
    t,
    startPartial(t, star('rerun-high'), '9', withoutPort(sent('2', '3', '6', '8'), '6', 'high'), 'partial_rerun_rule'),
    'a cached node whose provider runs again for the port the target reads',
    [RULE.portRerun('8', ['6'])],
    before
  );
  // The same with the ports swapped: the target 8 reads `low`, which node 6 lacks, and the cached node 9 reads `high`.
  expectRefused(
    t,
    startPartial(t, star('rerun-low'), '8', withoutPort(sent('2', '3', '6', '9'), '6', 'low'), 'partial_rerun_rule'),
    'the same with the other port of the provider missing',
    [RULE.portRerun('9', ['6'])],
    before
  );

  // Counterpart: with node 6 cached on both ports nothing runs again, node 8 keeps its cached output and only 9 runs.
  expectAccepted(ctx, {
    label: 'a cached node next to the target, its provider cached on both ports',
    workflow: star('rerun-keep'),
    original,
    target: '9',
    map: sent('2', '3', '6', '8'),
    reused: [['2', 'data'], ['3', 'data'], ['6', 'low'], ['6', 'high'], ['8', 'data']],
    written: [['9', 'data']],
    success: ['2', '3', '6', '9'],
    notRequested: ['8'],
    readable: [['9', 'data']],
    same: [['9', 'data']],
  });
}

/**
 * The loop with two members: seed -> [L: score -> second] -> after -> below, and seed -> side. `after` reads the last
 * member. A loop the target needs runs completely, so a cached node that reads it cannot be reused, unless every member
 * of the loop is cached too: then the loop is reused and so is what reads it. A loop the target does not need does not run.
 */
function loopRerun(ctx) {
  const { d, t, loop2Wf } = ctx;
  const original = { id: d.loop2.workflowId, map: d.loop2.outputs };
  const sent = (...ids) => cacheOf(d.loop2.outputs, ids);
  const before = runCount(t);

  const refused = [
    // `below` needs `after`, which reads the member `second`. The member `score` has no cached result, so L runs again and
    // the output of `after` was computed from a loop that is replaced.
    ['a cached node below a loop that the target needs, only the last member cached', 'below', sent('seed', 'second', 'after'), [RULE.loopRunsAgain('after', ['L'])]],
    // `after` reads the member `second`: when that member has no cached result, the output of `after` has no cached provider.
    ['a cached node reading a loop member that is not cached', 'below', sent('seed', 'score', 'after'), [RULE.cachedWithoutProvider('after', ['second'])]],
    ['a cached node reading a loop member that is not cached, no member cached', 'below', sent('seed', 'after'), [RULE.cachedWithoutProvider('after', ['second'])]],
  ];
  refused.forEach(([label, target, map, messages], i) => {
    expectRefused(t, startPartial(t, loop2Wf(`rerun-${i}`), target, map, 'partial_rerun_rule'), label, messages, before);
  });

  // Every member of the loop is cached, and so is the node after it: the loop is reused without an entry of its own, the
  // members and `after` keep their outputs, and only the target runs.
  expectAccepted(ctx, {
    label: 'a cached node below a loop that the target needs, every member cached (the loop is reused)',
    workflow: loop2Wf('rerun-reused'),
    original,
    target: 'below',
    map: sent('seed', 'score', 'second', 'after'),
    reused: [['seed', 'data'], ['score', 'data'], ['second', 'data'], ['after', 'data']],
    written: [['below', 'data']],
    success: ['seed', 'score', 'second', 'after', 'below'],
    reusedLoops: ['L'],
    notRequested: ['side'],
    absent: ['side'],
    same: [['below', 'data']],
  });

  // Every member cached but not the node after it: the loop is reused and the node after it runs, then the target.
  expectAccepted(ctx, {
    label: 'a loop the target needs, its members cached and the node after it not (the loop is reused)',
    workflow: loop2Wf('rerun-members'),
    original,
    target: 'below',
    map: sent('seed', 'score', 'second'),
    reused: [['seed', 'data'], ['score', 'data'], ['second', 'data']],
    written: [['after', 'data'], ['below', 'data']],
    success: ['seed', 'score', 'second', 'after', 'below'],
    reusedLoops: ['L'],
    notRequested: ['side'],
    absent: ['side'],
    same: [['after', 'data'], ['below', 'data']],
  });

  // One member has no cached result: the loop runs completely, the cached member is replaced, the node after it runs.
  expectAccepted(ctx, {
    label: 'a loop the target needs, one member cached and the other not',
    workflow: loop2Wf('rerun-needed'),
    original,
    target: 'below',
    map: sent('seed', 'score'),
    reused: [['seed', 'data']],
    written: [['score', 'data'], ['second', 'data'], ['after', 'data'], ['below', 'data']],
    success: ['seed', 'score', 'second', 'after', 'below'],
    loops: ['L'],
    notRequested: ['side'],
    absent: ['side'],
    same: [['score', 'data'], ['second', 'data'], ['after', 'data'], ['below', 'data']],
  });

  // The cache that was refused for the target `below`, now with a target that does not use the loop: the loop does not
  // run, so `after` stays valid. Only the node before the loop is reused; everything else that was cached is untouched.
  expectAccepted(ctx, {
    label: 'a cached node below a loop that the target does not need',
    workflow: loop2Wf('rerun-unused'),
    original,
    target: 'side',
    map: sent('seed', 'score', 'second', 'after'),
    reused: [['seed', 'data'], ['score', 'data'], ['second', 'data'], ['after', 'data']],
    written: [['side', 'data']],
    success: ['seed', 'side'],
    notRequested: ['L', 'score', 'second', 'after', 'below'],
    absent: ['below'],
    same: [['side', 'data']],
  });
}

/**
 * Two loops in a row, seed -> [L1: a1] -> [L2: b1] -> after, the member of the second reading the member of the first.
 * With every member cached both loops are reused and only `after` runs; with only the first loop's member cached the
 * first is reused and the second runs; with nothing but the node before them cached both run completely.
 */
function serialRerun(ctx) {
  const { d, serialWf } = ctx;
  const original = { id: d.serial.workflowId, map: d.serial.outputs };
  const sent = (...ids) => cacheOf(d.serial.outputs, ids);
  expectAccepted(ctx, {
    label: 'two loops in a row, a member of each cached (both loops are reused)',
    workflow: serialWf('rerun'),
    original,
    target: 'after',
    map: sent('seed', 'a1', 'b1'),
    reused: [['seed', 'data'], ['a1', 'data'], ['b1', 'data']],
    written: [['after', 'data']],
    success: ['seed', 'a1', 'b1', 'after'],
    reusedLoops: ['L1', 'L2'],
    same: [['after', 'data']],
  });
  expectAccepted(ctx, {
    label: 'two loops in a row, only the member of the first cached (the first loop is reused, the second runs)',
    workflow: serialWf('rerun-first'),
    original,
    target: 'after',
    map: sent('seed', 'a1'),
    reused: [['seed', 'data'], ['a1', 'data']],
    written: [['b1', 'data'], ['after', 'data']],
    success: ['seed', 'a1', 'b1', 'after'],
    reusedLoops: ['L1'],
    loops: ['L2'],
    same: [['b1', 'data'], ['after', 'data']],
  });
  expectAccepted(ctx, {
    label: 'two loops in a row, only the node before them cached (both loops run)',
    workflow: serialWf('rerun-none'),
    original,
    target: 'after',
    map: sent('seed'),
    reused: [['seed', 'data']],
    written: [['a1', 'data'], ['b1', 'data'], ['after', 'data']],
    success: ['seed', 'a1', 'b1', 'after'],
    loops: ['L1', 'L2'],
    same: [['a1', 'data'], ['b1', 'data'], ['after', 'data']],
  });
}

/**
 * Two splitters that feed two joins (see `twinOf`): lowJoin reads the port `low` of both splitters, the target highJoin
 * reads their `high` ports. A splitter cached without `high` runs again; lowJoin's cached output was computed from it.
 * The message lists the providers that run again, sorted (the edge from 7 is written before the one from 6).
 */
function twinRerun(ctx) {
  const { d, t, twinWf } = ctx;
  if (!d.twin) {
    return;
  }
  const original = { id: d.twin.workflowId, map: d.twin.outputs };
  const sent = (...ids) => cacheOf(d.twin.outputs, ids);
  const lowSide = ['2', '3', '6', '7', 'lowJoin'];
  const before = runCount(t);

  const refused = [
    ['a cached node whose two providers both run again', withoutPort(withoutPort(sent(...lowSide), '6', 'high'), '7', 'high'), [RULE.portRerun('lowJoin', ['6', '7'])]],
    ['a cached node whose first provider runs again', withoutPort(sent(...lowSide), '6', 'high'), [RULE.portRerun('lowJoin', ['6'])]],
    ['a cached node whose second provider runs again', withoutPort(sent(...lowSide), '7', 'high'), [RULE.portRerun('lowJoin', ['7'])]],
    // One message per kind of problem: lowJoin has a provider that is not cached and another that runs again.
    [
      'a cached node with one provider not cached and the other running again',
      withoutPort(sent('2', '3', '6', 'lowJoin'), '6', 'high'),
      [RULE.cachedWithoutProvider('lowJoin', ['7']), RULE.portRerun('lowJoin', ['6'])],
    ],
  ];
  refused.forEach(([label, map, messages], i) => {
    expectRefused(t, startPartial(t, twinWf(`rerun-${i}`), 'highJoin', map, 'partial_rerun_rule'), label, messages, before);
  });

  // Counterpart: both splitters cached on both ports, so nothing runs again and lowJoin keeps its cached output.
  expectAccepted(ctx, {
    label: 'a cached node whose two providers are cached on both ports',
    workflow: twinWf('rerun-keep'),
    original,
    target: 'highJoin',
    map: sent(...lowSide),
    reused: [['2', 'data'], ['3', 'data'], ['6', 'low'], ['6', 'high'], ['7', 'low'], ['7', 'high'], ['lowJoin', 'output']],
    written: [['highJoin', 'output']],
    success: ['2', '3', '6', '7', 'highJoin'],
    notRequested: ['lowJoin'],
    readable: [['highJoin', 'output']],
    same: [['highJoin', 'output']],
  });
}

/**
 * A splitter that feeds a loop member and a plain node, both read by a join (see `forcedOf`). Node 6 cached without its
 * `high` port runs again for R. The cached loop member m1 reads `low` of it: when the target needs the loop (Z) the
 * member is replaced anyway, so the request is accepted; when it does not (the target R), the member is judged like a
 * plain node and the request is refused.
 */
function forcedRerun(ctx) {
  const { d, t, forcedWf } = ctx;
  if (!d.forced) {
    return;
  }
  const original = { id: d.forced.workflowId, map: d.forced.outputs };
  const lacking = (...ids) => withoutPort(cacheOf(d.forced.outputs, ids), '6', 'high');
  const before = runCount(t);

  expectRefused(
    t,
    startPartial(t, forcedWf('rerun-member'), 'R', lacking('2', '3', '6', 'm1'), 'partial_rerun_rule'),
    'a cached member of a loop the target does not need, its provider running again',
    [RULE.portRerun('m1', ['6'])],
    before
  );

  expectAccepted(ctx, {
    label: 'a cached loop member that reads a provider running again for another port',
    workflow: forcedWf('rerun-needed'),
    original,
    target: 'Z',
    map: lacking('2', '3', '6', 'm1'),
    reused: [['2', 'data'], ['3', 'data']],
    written: [['6', 'low'], ['6', 'high'], ['m1', 'data'], ['R', 'data'], ['Z', 'output']],
    success: ['2', '3', '6', 'm1', 'R', 'Z'],
    loops: ['L'],
    readable: [['Z', 'output']],
    same: [['6', 'low'], ['6', 'high'], ['m1', 'data'], ['R', 'data'], ['Z', 'output']],
  });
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
