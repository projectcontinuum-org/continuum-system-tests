// api-server: /api/v1/node-explorer (palette tree, search, documentation, task-queue lookup, the exact definition of one
// node and the batch availability check).
// The node registry is shared by all tenants by design, so there is no ownership scoping to test here: the answers must
// be the same for every tenant, which is what the "another tenant" checks assert.
// The "expired" checks need a node that was registered and then expired. They use the synthetic registry-expiry probe
// node, which `make registry-ttl` publishes and which stays stored; on a stack that never ran it they are skipped (a
// warning says so), and a probe that is still inside its time to live is waited out (up to ~50 s).
//   ./run.sh suites/api/node-explorer.js
import { check, fail, sleep } from 'k6';
import { cfg } from '../../lib/config.js';
import { tenant, tenantIds } from '../../lib/tenant.js';
import { FIXTURE_NODES, missingNodes } from '../../lib/capabilities.js';
import { flattenTree, isProblemJson, newRunId, safeJson, sameJson } from '../../lib/util.js';
import { LOOP_NODE_MODEL, workflowNode, workflowOf } from '../../lib/loopmodel.js';
import { PROBE_NODE_ID, PROBE_TITLE } from '../../lib/registryprobe.js';
import {
  AVAILABILITY_MAX_ID_LENGTH,
  AVAILABILITY_MAX_IDS,
  AVAILABILITY_STATUSES,
  expectedAvailability,
  isFilledText,
  isPlainObject,
  portProblems,
  registeredDifferenceWarnings,
  unregisteredIds,
} from '../../lib/nodedefinition.js';

export const options = {
  vus: 1,
  iterations: 1,
  setupTimeout: '120s',
  thresholds: { checks: ['rate==1'] },
};

const N = '/api/v1/node-explorer';
const ANOMALY = 'org.projectcontinuum.feature.base.analytics.node.AnomalyDetectorZScoreNodeModel';

/** The availability status of the probe node right now ('ERROR' if the check itself did not answer). */
function probeStatus(t) {
  const res = t.post(cfg.apiServer, `${N}/nodes/availability`, { nodeIds: [PROBE_NODE_ID] }, { endpoint: 'ne_availability' });
  const nodes = (safeJson(res.body) || {}).nodes || [];
  return res.status === 200 && nodes.length === 1 ? nodes[0].status : 'ERROR';
}

export function setup() {
  const runId = cfg.runId || newRunId();
  const [a, b] = tenantIds(runId, ['nodes', 'nodes-other']);
  const missing = missingNodes(tenant(a), FIXTURE_NODES);
  if (missing.length > 0) {
    fail(`feature-base worker is not serving: ${missing.join(', ')}`);
  }

  // The expired case: the probe node must have been registered once and be past its time to live.
  let probe = probeStatus(tenant(a));
  const deadline = Date.now() + 50000;
  while (probe === 'LIVE' && Date.now() < deadline) {
    sleep(5);
    probe = probeStatus(tenant(a));
  }
  if (probe !== 'EXPIRED') {
    console.warn(`SKIP: the expired-node checks need the registry probe node to be expired, but it is ${probe} (run 'make registry-ttl' once on this stack to store it)`);
  }
  return { a, b, runId, probe };
}

export default function (d) {
  const t = tenant(d.a);
  const A = cfg.apiServer;

  // --- children: the roots are categories, and a category can be opened
  const roots = t.get(A, `${N}/children?parentId=`, { endpoint: 'ne_children' });
  const rootItems = safeJson(roots.body) || [];
  check(roots, {
    'children of the root is 200 and a non-empty array': (r) => r.status === 200 && Array.isArray(rootItems) && rootItems.length > 0,
    'every root is a CATEGORY with an id and a name': () => rootItems.every((i) => i.type === 'CATEGORY' && i.id && i.name),
    'roots report that they have children': () => rootItems.every((i) => i.hasChildren === true),
  });
  const first = rootItems[0] || {};
  const opened = safeJson(t.get(A, `${N}/children?parentId=${encodeURIComponent(first.id)}`).body) || [];
  check(opened, {
    'opening a category returns its non-empty children': (c) => Array.isArray(c) && c.length > 0,
    'children are CATEGORY or NODE': (c) => c.every((i) => i.type === 'CATEGORY' || i.type === 'NODE'),
  });
  check(t.get(A, `${N}/children?parentId=${encodeURIComponent('No/Such/Category')}`), {
    'children of an unknown parent is an empty list (200)': (r) => r.status === 200 && (safeJson(r.body) || []).length === 0,
  });

  // --- search: matches come back nested under their categories
  const search = t.get(A, `${N}/search?query=Anomaly`, { endpoint: 'ne_search' });
  const nodes = flattenTree(safeJson(search.body)).filter((i) => i.type === 'NODE');
  const anomaly = nodes.find((i) => i.id === ANOMALY) || {};
  check(search, {
    'search is 200': (r) => r.status === 200,
    'search finds the Anomaly Detector node': () => !!anomaly.id,
    'a found node carries its node info': () => !!anomaly.nodeInfo && anomaly.nodeInfo.id === ANOMALY && !!anomaly.nodeInfo.title,
  });
  check(t.get(A, `${N}/search?query=`), { 'a blank search is an empty list': (r) => r.status === 200 && (safeJson(r.body) || []).length === 0 });
  check(t.get(A, `${N}/search`), { 'search without the query parameter is 400': (r) => r.status === 400 });
  check(t.get(A, `${N}/search?query=zzz-no-such-node-zzz`), {
    'a search with no match is an empty list': (r) => r.status === 200 && (safeJson(r.body) || []).length === 0,
  });

  // --- documentation
  const doc = t.get(A, `${N}/nodes/${ANOMALY}/documentation`, { endpoint: 'ne_doc' });
  check(doc, {
    'documentation is 200 markdown': (r) => r.status === 200 && String(r.headers['Content-Type']).indexOf('text/markdown') === 0,
    'documentation starts with a heading': (r) => r.body.trim().indexOf('#') === 0,
  });
  check(t.get(A, `${N}/nodes/no.such.Node/documentation`), { 'documentation of an unknown node is 404': (r) => r.status === 404 });

  // --- task-queue lookup: only registered nodes are in the answer
  const queues = t.post(A, `${N}/nodes/task-queues`, [ANOMALY, 'no.such.Node'], { endpoint: 'ne_queues' });
  const map = safeJson(queues.body) || {};
  check(queues, {
    'task-queues is 200': (r) => r.status === 200,
    'a registered node maps to a task queue': () => typeof map[ANOMALY] === 'string' && map[ANOMALY].length > 0,
    'an unregistered node is left out': () => map['no.such.Node'] === undefined,
  });

  // --- the registry is global: another tenant sees the same palette
  const other = tenant(d.b);
  const otherNodes = flattenTree(safeJson(other.get(A, `${N}/search?query=Anomaly`).body)).filter((i) => i.type === 'NODE');
  check(otherNodes, { 'another tenant sees the same nodes (the registry is shared by design)': (n) => n.some((i) => i.id === ANOMALY) });

  definitionChecks(d, t, other);
  availabilityChecks(d, t, other);
}

// ---------------------------------------------------------------------------------------------------------------------
// The exact definition of one node: GET /nodes/{nodeId}

const portIds = (ports) => Object.keys(ports || {}).sort();
const shortName = (id) => id.substring(id.lastIndexOf('.') + 1);
const isJson = (res) => String(res.headers['Content-Type']).indexOf('application/json') === 0;

/** The node's definition through the exact lookup, as `{res, def}`. */
function definitionOf(t, nodeId, endpoint = 'ne_definition') {
  const res = t.get(cfg.apiServer, `${N}/nodes/${encodeURIComponent(nodeId)}`, { endpoint });
  return { res, def: safeJson(res.body) || {} };
}

/** Whether the platform's validation reports the node data as different from the registered node, for a one-node workflow. */
function differenceWarnings(t, d, label, node) {
  const model = workflowOf({ runId: d.runId, tenant: d.a, label, nodes: [node] });
  const res = t.post(cfg.apiServer, '/api/v1/workflow/validate', model, { endpoint: 'ne_validate' });
  return { res, report: safeJson(res.body) || {} };
}

function definitionChecks(d, t, other) {
  const A = cfg.apiServer;
  const live = FIXTURE_NODES.concat([LOOP_NODE_MODEL]);

  for (const id of live) {
    const name = shortName(id);
    const { res, def } = definitionOf(t, id);
    check(res, {
      [`definition of ${name}: 200 JSON`]: (r) => r.status === 200 && isJson(r),
      [`definition of ${name}: id and node model are the requested id`]: () => def.id === id && def.nodeModel === id,
      [`definition of ${name}: has a title and a description`]: () => isFilledText(def.title) && isFilledText(def.description),
      [`definition of ${name}: carries default settings, a settings schema and a UI schema`]: () =>
        isPlainObject(def.properties) && isPlainObject(def.propertiesSchema) && isPlainObject(def.propertiesUISchema) && def.propertiesSchema.type === 'object',
      [`definition of ${name}: every default setting is described by the schema`]: () =>
        Object.keys(def.properties || {}).every((p) => ((def.propertiesSchema || {}).properties || {})[p] !== undefined),
      [`definition of ${name}: the input and output ports are named and typed`]: () => portProblems(def.inputs).length === 0 && portProblems(def.outputs).length === 0,
    });

    // The definition is the same registered data the palette search carries for the node.
    const hits = flattenTree(safeJson(t.get(A, `${N}/search?query=${encodeURIComponent(def.title || name)}`).body)).filter((i) => i.type === 'NODE' && i.id === id);
    check(hits, {
      [`definition of ${name}: equals the node info the palette search returns`]: (h) => h.length > 0 && sameJson(h[0].nodeInfo, def),
    });
  }

  // The ports and defaults the fixture nodes are known to have.
  const create = definitionOf(t, FIXTURE_NODES[0]).def;
  const anomaly = definitionOf(t, FIXTURE_NODES[1]).def;
  const splitter = definitionOf(t, FIXTURE_NODES[2]).def;
  const loop = definitionOf(t, LOOP_NODE_MODEL).def;
  check(null, {
    'definition of CreateTableNodeModel: no input port and one output port, data': () => portIds(create.inputs).length === 0 && portIds(create.outputs).join() === 'data',
    'definition of CreateTableNodeModel: the default settings hold the table template': () => typeof (create.properties || {}).jsonArrayString === 'string' && create.properties.jsonArrayString.length > 0,
    'definition of AnomalyDetectorZScoreNodeModel: input data and output data, and its default settings': () =>
      portIds(anomaly.inputs).join() === 'data' && portIds(anomaly.outputs).join() === 'data' && (anomaly.properties || {}).valueCol === 'value' && (anomaly.properties || {}).zThreshold === 2,
    'definition of ConditionalSplitterNodeModel: input data and the two outputs high and low': () => portIds(splitter.inputs).join() === 'data' && portIds(splitter.outputs).join() === 'high,low',
    'definition of the Loop: a node without ports and the registered loop settings': () =>
      !loop.inputs && !loop.outputs && loop.title === 'Loop' && loop.properties.maxIterations === 50 && loop.properties.onLimit === 'fail' && loop.properties.onNonBooleanResult === 'fail' && loop.properties.check === 'after',
    'definition of the Loop: the default condition is the one its schema declares': () =>
      isFilledText((loop.properties || {}).condition) && loop.properties.condition === (((loop.propertiesSchema || {}).properties || {}).condition || {}).default,
  });

  // The definition is complete: a node built from it is not reported as different from the registered node.
  // The positive control: the same node with a port added, or with its settings schema changed, is.
  for (const id of FIXTURE_NODES) {
    const name = shortName(id);
    const def = definitionOf(t, id).def;
    const clean = differenceWarnings(t, d, `definition-${name}`, workflowNode({ id: 'n', template: def }));
    const morePorts = JSON.parse(JSON.stringify(def));
    morePorts.outputs = { ...(morePorts.outputs || {}), extra: { name: 'extra', contentType: 'text/plain' } };
    const otherSchema = JSON.parse(JSON.stringify(def));
    otherSchema.propertiesSchema = { ...otherSchema.propertiesSchema, title: 'changed by the system test' };
    const withPort = differenceWarnings(t, d, `definition-${name}-port`, workflowNode({ id: 'n', template: morePorts }));
    const withSchema = differenceWarnings(t, d, `definition-${name}-schema`, workflowNode({ id: 'n', template: otherSchema }));
    check(null, {
      [`definition of ${name}: validation takes it as the registered node (200, valid, nothing differs)`]: () =>
        clean.res.status === 200 && clean.report.valid === true && registeredDifferenceWarnings(clean.report).length === 0,
      [`definition of ${name}: validation does report a copy with an extra port as different`]: () => withPort.res.status === 200 && registeredDifferenceWarnings(withPort.report).length > 0,
      [`definition of ${name}: validation does report a copy with a changed settings schema as different`]: () => withSchema.res.status === 200 && registeredDifferenceWarnings(withSchema.report).length > 0,
    });
  }

  // The registry is shared: another tenant gets the identical definition.
  check(null, {
    'definition of CreateTableNodeModel is the same for another tenant': () => sameJson(definitionOf(other, FIXTURE_NODES[0]).def, create),
    'definition of the Loop is the same for another tenant': () => sameJson(definitionOf(other, LOOP_NODE_MODEL).def, loop),
  });

  // A node that is stored but past its time to live still has a definition, though the palette no longer lists it.
  if (d.probe === 'EXPIRED') {
    const { res, def } = definitionOf(t, PROBE_NODE_ID);
    const hits = flattenTree(safeJson(t.get(A, `${N}/search?query=${encodeURIComponent(PROBE_TITLE)}`).body)).filter((i) => i.type === 'NODE' && i.id === PROBE_NODE_ID);
    check(res, {
      'definition of an expired node: 200 with its id and title': (r) => r.status === 200 && isJson(r) && def.id === PROBE_NODE_ID && def.nodeModel === PROBE_NODE_ID && def.title === PROBE_TITLE,
      'definition of an expired node: its ports are empty, as registered': () => portProblems(def.inputs).length === 0 && portIds(def.outputs).length === 0,
      'definition of an expired node: the palette search no longer lists it': () => hits.length === 0,
      'definition of an expired node is the same for another tenant': () => sameJson(definitionOf(other, PROBE_NODE_ID).def, def),
    });
  }

  // An unknown id: 404 with a ProblemDetail, matched exactly.
  const unknownId = `systest-${d.runId}.NoSuchNode`;
  const unknown = definitionOf(t, unknownId, 'ne_definition_unknown');
  check(unknown.res, {
    'definition of an unknown node is 404': (r) => r.status === 404,
    'definition of an unknown node is a ProblemDetail (application/problem+json)': (r) => isProblemJson(r.headers['Content-Type']),
    'definition of an unknown node: status 404, title and a detail saying why': () => unknown.def.status === 404 && isFilledText(unknown.def.title) && isFilledText(unknown.def.detail),
    'definition of an unknown node: the instance is the requested path': () => String(unknown.def.instance).endsWith(`${N}/nodes/${unknownId}`),
  });
  const real = FIXTURE_NODES[0];
  check(null, {
    'definition lookup is exact: the id in lower case is 404': () => definitionOf(t, real.toLowerCase()).res.status === 404,
    'definition lookup is exact: a prefix of a registered id is 404': () => definitionOf(t, real.substring(0, real.length - 1)).res.status === 404,
    'definition lookup is exact: a registered id with a trailing space is 404': () => definitionOf(t, `${real} `).res.status === 404,
    'definition lookup is read-only: POST to a node is 405': () => t.post(A, `${N}/nodes/${real}`, {}).status === 405,
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// The batch availability check: POST /nodes/availability

function availability(t, nodeIds, endpoint = 'ne_availability') {
  const res = t.post(cfg.apiServer, `${N}/nodes/availability`, { nodeIds }, { endpoint });
  return { res, body: safeJson(res.body) || {}, nodes: (safeJson(res.body) || {}).nodes };
}

/** A body that is sent exactly as given (it need not be JSON), with the given content type. */
function rawAvailability(t, body, contentType = 'application/json') {
  return t.postRaw(cfg.apiServer, `${N}/nodes/availability`, body, contentType, { endpoint: 'ne_availability_raw' });
}

function availabilityChecks(d, t, other) {
  const A = cfg.apiServer;
  const liveIds = FIXTURE_NODES.concat([LOOP_NODE_MODEL]);
  const unknownId = `systest-${d.runId}.NoSuchNode`;
  const expired = d.probe === 'EXPIRED';
  const statusOf = (id) => (liveIds.indexOf(id) >= 0 ? 'LIVE' : id === PROBE_NODE_ID && expired ? 'EXPIRED' : 'UNKNOWN');

  // Registered nodes are LIVE, an id nobody registered is UNKNOWN, a registered node past its time to live is EXPIRED.
  const mixed = availability(t, liveIds.concat([unknownId]));
  check(mixed.res, {
    'availability: 200 JSON with a list of nodes': (r) => r.status === 200 && isJson(r) && Array.isArray(mixed.nodes),
    'availability: every answer has a node id and one of LIVE, EXPIRED, UNKNOWN': () => mixed.nodes.every((n) => typeof n.nodeId === 'string' && AVAILABILITY_STATUSES.indexOf(n.status) >= 0),
    'availability: the registered nodes (three fixture nodes and the Loop) are LIVE': () => liveIds.every((id) => (mixed.nodes.find((n) => n.nodeId === id) || {}).status === 'LIVE'),
    'availability: an id no worker registered is UNKNOWN': () => (mixed.nodes.find((n) => n.nodeId === unknownId) || {}).status === 'UNKNOWN',
    'availability: the answer holds exactly one entry per requested id': () => sameJson(mixed.nodes, expectedAvailability(liveIds.concat([unknownId]), statusOf)),
  });

  if (expired) {
    const gone = availability(t, [PROBE_NODE_ID]);
    check(gone.res, {
      'availability: a registered node past its time to live is EXPIRED': (r) => r.status === 200 && sameJson(gone.nodes, [{ nodeId: PROBE_NODE_ID, status: 'EXPIRED' }]),
    });
  }

  // Duplicates are answered once, in the order the ids were first asked for.
  const asked = [unknownId, FIXTURE_NODES[0], unknownId].concat(expired ? [PROBE_NODE_ID] : []).concat([FIXTURE_NODES[0], ANOMALY, unknownId, ANOMALY]);
  const deduped = availability(t, asked);
  check(deduped.res, {
    'availability: duplicate ids are answered once': (r) => r.status === 200 && deduped.nodes.length === new Set(asked).size,
    'availability: the answer follows the order the ids were first asked for': () => sameJson(deduped.nodes, expectedAvailability(asked, statusOf)),
  });
  const reversed = availability(t, asked.slice().reverse());
  check(reversed.res, {
    'availability: asking in the opposite order gives the opposite order': (r) => r.status === 200 && sameJson(reversed.nodes, expectedAvailability(asked.slice().reverse(), statusOf)),
  });
  check(availability(t, [FIXTURE_NODES[0].toLowerCase(), FIXTURE_NODES[0]]), {
    'availability: ids are case-sensitive (the id in lower case is UNKNOWN, the real one LIVE)': (r) =>
      r.res.status === 200 && sameJson(r.nodes, [{ nodeId: FIXTURE_NODES[0].toLowerCase(), status: 'UNKNOWN' }, { nodeId: FIXTURE_NODES[0], status: 'LIVE' }]),
  });

  // An empty list is an empty answer.
  const empty = availability(t, []);
  check(empty.res, {
    'availability: an empty list is 200 with an empty list of nodes': (r) => r.status === 200 && Array.isArray(empty.nodes) && empty.nodes.length === 0,
  });

  // The size limits: 500 ids of at most 500 characters each.
  const bulk = unregisteredIds(`systest-${d.runId}.bulk.`, AVAILABILITY_MAX_IDS);
  const full = availability(t, bulk, 'ne_availability_500');
  check(full.res, {
    [`availability: ${AVAILABILITY_MAX_IDS} ids are accepted and each is answered, in order`]: (r) =>
      r.status === 200 && full.nodes.length === AVAILABILITY_MAX_IDS && full.nodes[0].nodeId === bulk[0] && full.nodes[AVAILABILITY_MAX_IDS - 1].nodeId === bulk[AVAILABILITY_MAX_IDS - 1],
    [`availability: ${AVAILABILITY_MAX_IDS} unregistered ids are all UNKNOWN`]: () => full.nodes.every((n) => n.status === 'UNKNOWN'),
  });
  const same = availability(t, new Array(AVAILABILITY_MAX_IDS).fill(FIXTURE_NODES[0]), 'ne_availability_500');
  check(same.res, { [`availability: ${AVAILABILITY_MAX_IDS} copies of one id are accepted and answered once`]: (r) => r.status === 200 && sameJson(same.nodes, [{ nodeId: FIXTURE_NODES[0], status: 'LIVE' }]) });
  const tooMany = availability(t, unregisteredIds(`systest-${d.runId}.bulk.`, AVAILABILITY_MAX_IDS + 1), 'ne_availability_501');
  check(tooMany.res, {
    [`availability: ${AVAILABILITY_MAX_IDS + 1} ids are rejected with 400`]: (r) => r.status === 400,
    'availability: too many ids is a ProblemDetail that names the limit': (r) => isProblemJson(r.headers['Content-Type']) && tooMany.body.status === 400 && String(tooMany.body.detail).indexOf(String(AVAILABILITY_MAX_IDS)) >= 0,
  });
  check(availability(t, new Array(AVAILABILITY_MAX_IDS + 1).fill(FIXTURE_NODES[0]), 'ne_availability_501').res, {
    [`availability: ${AVAILABILITY_MAX_IDS + 1} ids are rejected even when they are all the same id (the request is counted before duplicates are dropped)`]: (r) => r.status === 400,
  });

  const longest = 'x'.repeat(AVAILABILITY_MAX_ID_LENGTH);
  const tooLong = availability(t, [`${longest}y`]);
  check(tooLong.res, {
    [`availability: an id of ${AVAILABILITY_MAX_ID_LENGTH + 1} characters is rejected with 400`]: (r) => r.status === 400,
    'availability: an over-long id is a ProblemDetail': (r) => isProblemJson(r.headers['Content-Type']) && isFilledText(tooLong.body.detail),
  });
  check(availability(t, [longest]), {
    [`availability: an id of exactly ${AVAILABILITY_MAX_ID_LENGTH} characters is accepted (UNKNOWN)`]: (r) => r.res.status === 200 && sameJson(r.nodes, [{ nodeId: longest, status: 'UNKNOWN' }]),
  });

  for (const [name, ids] of [
    ['an empty id', ['']],
    ['a blank id (spaces)', ['   ']],
    ['a blank id (a tab)', ['\t']],
    ['an empty id among valid ones', [FIXTURE_NODES[0], '', ANOMALY]],
  ]) {
    const res = availability(t, ids);
    check(res.res, {
      [`availability: ${name} is rejected with 400`]: (r) => r.status === 400,
      [`availability: ${name} is a ProblemDetail`]: (r) => isProblemJson(r.headers['Content-Type']) && res.body.status === 400 && isFilledText(res.body.detail),
    });
  }
  check(availability(t, ['a\u0000b']).res, { 'availability: an id with a NUL character is rejected with 400, not an error': (r) => r.status === 400 });

  // A body that is not a request: 400 with a ProblemDetail, never a 5xx.
  for (const [name, body] of [
    ['truncated JSON', '{"nodeIds": ['],
    ['text that is not JSON', 'not json at all'],
    ['an empty body', ''],
    ['an empty object (no nodeIds)', '{}'],
    ['a null list', '{"nodeIds": null}'],
    ['a list that is a string', '{"nodeIds": "abc"}'],
    ['a list that is an object', '{"nodeIds": {}}'],
    ['a bare array instead of an object', '[]'],
    ['a null id', '{"nodeIds": [null]}'],
    ['an id that is an object', '{"nodeIds": [{}]}'],
    ['an id that is a list', '{"nodeIds": [[]]}'],
  ]) {
    const res = rawAvailability(t, body);
    check(res, {
      [`availability: ${name} is rejected with 400`]: (r) => r.status === 400,
      [`availability: ${name} is a ProblemDetail`]: (r) => isProblemJson(r.headers['Content-Type']) && (safeJson(r.body) || {}).status === 400,
    });
  }
  check(rawAvailability(t, '{"nodeIds": []}', 'text/plain'), { 'availability: a body that is not declared as JSON is 415': (r) => r.status === 415 });

  // The three answers agree with the other node endpoints.
  const hitsOf = (title, id) => flattenTree(safeJson(t.get(A, `${N}/search?query=${encodeURIComponent(title)}`).body)).filter((i) => i.type === 'NODE' && i.id === id);
  const createTitle = definitionOf(t, FIXTURE_NODES[0]).def.title;
  check(null, {
    'a LIVE node has a definition and is listed by the palette search': () => definitionOf(t, FIXTURE_NODES[0]).res.status === 200 && hitsOf(createTitle, FIXTURE_NODES[0]).length === 1,
    'an UNKNOWN id has no definition (404)': () => definitionOf(t, unknownId).res.status === 404,
  });
  if (expired) {
    check(null, {
      'an EXPIRED node still has a definition (200) but is not listed by the palette search': () => definitionOf(t, PROBE_NODE_ID).res.status === 200 && hitsOf(PROBE_TITLE, PROBE_NODE_ID).length === 0,
    });
  }

  // The registry is shared: another tenant gets the same answers.
  check(availability(other, asked), {
    'availability is the same for another tenant (the registry is shared by design)': (r) => r.res.status === 200 && sameJson(r.nodes, deduped.nodes),
  });
}
