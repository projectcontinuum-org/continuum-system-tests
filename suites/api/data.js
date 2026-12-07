// api-server: /api/v1/data (node output preview) and the CONTNM-161 input-validation regression checks.
// Outputs are stored and addressed by the run's workflow id, the id `POST /api/v1/workflow` returns: every stored
// reference is `{remote}<workflowId>/<nodeId>/<executionFolder>/output.<port>.parquet` (one execution folder per
// attempt), and only node and port come from it; the api-server finds the execution folder from the run record.
// A node id outside ^[A-Za-z0-9_]{1,64}$ (`../escape`, a control character, `node-2`) is 400 problem+json at start and
// at schedule create, and validate reports it (valid:false); nothing is stored. A NUL anywhere in a JSON body is 400
// "Invalid request body" with a JSON pointer to it and no NUL echoed back, also when the body is sent as Latin-1
// (`charset=ISO-8859-1`); a valid Latin-1 body is accepted, an unknown or undecodable charset on a JSON media type is
// 400 (a non-JSON type such as `text/plain;charset=klingon` stays 415). A malformed JSON body on start and validate is
// 400 "Bad Request" with one `errors` entry, `warnings: []` and nothing of the body echoed.
//   ./run.sh suites/api/data.js
import { check, fail } from 'k6';
import { cfg } from '../../lib/config.js';
import { tenant, tenantIds } from '../../lib/tenant.js';
import { FIXTURE_NODES, missingNodes } from '../../lib/capabilities.js';
import { outputPath, startWorkflow, waitForRecord, waitForTerminal, workflowModel } from '../../lib/workflows.js';
import { executionFolderOf, isProblemJson, latin1Bytes, newRunId, outputsOf, pageContent, rekeyNode, safeJson, storedReferenceEntriesOf, storedReferencesOf, storedUnder } from '../../lib/util.js';

export const options = {
  vus: 1,
  iterations: 1,
  thresholds: { checks: ['rate==1'] },
};

export function setup() {
  const runId = cfg.runId || newRunId();
  const [owner, other] = tenantIds(runId, ['data', 'data-other']);
  const t = tenant(owner);
  const missing = missingNodes(t, FIXTURE_NODES);
  if (missing.length > 0) {
    fail(`feature-base worker is not serving: ${missing.join(', ')}`);
  }
  const { workflowId, startedAt } = startWorkflow(t, runId);
  if (!workflowId) {
    fail('workflow did not start');
  }
  waitForTerminal(t, workflowId, startedAt);
  const record = waitForRecord(t, workflowId, (r) => outputsOf(r).length > 0, 45);
  const outputs = outputsOf(record);
  return { runId, owner, other, workflowId, output: outputs[0], outputs, references: storedReferencesOf(record), entries: storedReferenceEntriesOf(record) };
}

export default function (d) {
  const t = tenant(d.owner);
  const o = tenant(d.other);
  const A = cfg.apiServer;
  const out = d.output;
  const W = d.workflowId;
  const at = (address, page, size) => outputPath(W, address, page, size);
  check(d, { 'setup: found a stored output (node, port)': (x) => !!x.output });

  // --- outputs are stored under the workflow id the start call returned
  check(d, {
    'every stored reference of the run starts with {remote}<workflowId>/': (x) =>
      x.references.length > 0 && x.references.every((ref) => storedUnder(ref, x.workflowId)),
    'every stored reference names an execution folder <yyyyMMdd>T<HHmmssSSS>Z-<uuid v4> under its node': (x) =>
      x.entries.length > 0 && x.entries.every((e) => !!executionFolderOf(e.reference, x.workflowId, e.nodeId)),
  });

  // --- the owner reads rows
  const page = t.get(A, at(out, 0, 2), { endpoint: 'data_page' });
  const body = safeJson(page.body) || {};
  const row = (body.data || [])[0] || [];
  check(page, {
    'the owner reads their output by the workflow id (200)': (r) => r.status === 200,
    'the page has the paging fields': () =>
      ['currentPage', 'currentPageSize', 'totalPages', 'totalElements'].every((k) => typeof body[k] === 'number') &&
      typeof body.hasNext === 'boolean' && typeof body.hasPrevious === 'boolean',
    'pageSize=2 returns two rows': () => Array.isArray(body.data) && body.data.length === 2,
    'the first page has no previous page': () => body.currentPage === 0 && body.hasPrevious === false,
    'totalPages matches totalElements / pageSize': () => body.totalPages === Math.ceil(body.totalElements / 2),
    'there are more rows after the first page': () => body.hasNext === true,
    'a cell has a name, a content type and a base64 value': () =>
      row.length > 0 && row.every((c) => c.name && c.contentType && typeof c.value === 'string'),
  });
  const second = safeJson(t.get(A, at(out, 1, 2)).body) || {};
  check(second, {
    'the second page is page 1 and has a previous page': (b) => b.currentPage === 1 && b.hasPrevious === true,
    'the second page holds different rows': (b) => JSON.stringify(b.data) !== JSON.stringify(body.data),
  });
  // Every output of the run is readable, not just the first port.
  for (const other of d.outputs) {
    check(t.get(A, at(other, 0, 1)), { [`output ${other.nodeId}/${other.outputId} is readable by the workflow id`]: (r) => r.status === 200 });
  }

  // --- paging limits (CONTNM-161): rejected before any data is read, as RFC 7807 problem+json
  for (const [name, p, s] of [['pageSize 0', 0, 0], ['pageSize 1001', 0, 1001], ['pageSize -1', 0, -1], ['page -1', -1, 10]]) {
    const res = t.get(A, at(out, p, s), { endpoint: 'data_bad_paging' });
    check(res, {
      [`${name} is rejected with 400`]: (r) => r.status === 400,
      [`${name} rejection is application/problem+json`]: (r) => isProblemJson(r.headers['Content-Type']),
    });
  }
  check(t.get(A, at(out, 0, 1000)), { 'the largest allowed pageSize (1000) is accepted': (r) => r.status === 200 });
  check(t.get(A, `${at(out).split('?')[0]}?page=abc`), { 'a non-numeric page is 400': (r) => r.status === 400 });

  // --- id validation (CONTNM-161): node and output ids go into a file path and an S3 key
  const base = `/api/v1/data/${encodeURIComponent(W)}/nodes`;
  const hostile = [
    ['a quote and SQL', "x'); SELECT 1; --"],
    ['a space', 'a b'],
    ['a backtick', '`id`'],
    ['a dollar sign', '$(id)'],
    ['dots only', '..'],
    ['an encoded slash', '..%2F..%2Fx'],
  ];
  for (const [name, bad] of hostile) {
    const enc = bad.indexOf('%') >= 0 ? bad : encodeURIComponent(bad);
    const asNode = t.get(A, `${base}/${enc}/outputs/${encodeURIComponent(out.outputId)}`, { endpoint: 'data_hostile' });
    check(asNode, { [`${name} as the node id is a client error`]: (r) => r.status >= 400 && r.status < 500 });
    const asOutput = t.get(A, `${base}/${encodeURIComponent(out.nodeId)}/outputs/${enc}`, { endpoint: 'data_hostile' });
    check(asOutput, { [`${name} as the output id is a client error`]: (r) => r.status >= 400 && r.status < 500 });
  }
  // The two that reach the validator are 400 problem+json (the others may be stopped earlier by the web server).
  check(t.get(A, `${base}/${encodeURIComponent(out.nodeId)}/outputs/${encodeURIComponent("x'); SELECT 1; --")}`), {
    'a quote in the output id is a 400 problem+json from the validator': (r) => r.status === 400 && isProblemJson(r.headers['Content-Type']),
  });
  check(t.get(A, `${base}/${encodeURIComponent("x'); SELECT 1; --")}/outputs/${encodeURIComponent(out.outputId)}`), {
    'a quote in the node id is a 400 problem+json from the validator': (r) => r.status === 400 && isProblemJson(r.headers['Content-Type']),
  });
  // Hostile workflow ids never reach a file or S3 key: ownership is checked first, so none of them is served. The
  // 400 of the id rules is unit-tested; over HTTP an id nobody owns is simply not found (or stopped by the server).
  for (const [name, bad] of [
    ['a quote and SQL', "x'); SELECT 1; --"],
    ['a space', 'a b'],
    ['dots only', '..'],
    ['a single dot', '.'],
    ['an encoded slash', '..%2F..%2Fx'],
    ['256 characters', 'w'.repeat(256)],
  ]) {
    const enc = bad.indexOf('%') >= 0 ? bad : encodeURIComponent(bad);
    check(t.get(A, `/api/v1/data/${enc}/nodes/${encodeURIComponent(out.nodeId)}/outputs/${encodeURIComponent(out.outputId)}`, { endpoint: 'data_hostile_workflow' }), {
      [`${name} as the workflow id is a client error, never served`]: (r) => r.status >= 400 && r.status < 500,
    });
  }
  // A scheduled run's id has colons (`<scheduleId>-<RFC 3339 time>`): the id rules accept it, so one nobody owns is
  // 404 "not found", not 400 "invalid id".
  const colonId = `${W}-2026-11-22T01:00:00Z`;
  const colon = t.get(A, outputPath(colonId, out), { endpoint: 'data_colon' });
  check(colon, {
    'a workflow id with colons that nobody owns is 404, not 400': (r) => r.status === 404,
    'a workflow id with colons that nobody owns: the 404 is problem+json': (r) => isProblemJson(r.headers['Content-Type']),
  });

  // --- ownership: another tenant and an unknown workflow id get the same 404
  const denied = o.get(A, at(out), { endpoint: 'data_other_tenant' });
  const unknown = t.get(A, outputPath('no-such-workflow', out), { endpoint: 'data_unknown' });
  check(denied, { 'another tenant gets 404 for the owner\'s output': (r) => r.status === 404 });
  check(unknown, { 'an unknown workflow id is 404': (r) => r.status === 404 });
  check(denied, {
    'an unowned and an unknown workflow id give the same 404 detail ("Workflow run not found")': (r) => {
      const a = safeJson(r.body) || {};
      const b = safeJson(unknown.body) || {};
      return a.detail === 'Workflow run not found' && a.detail === b.detail && a.status === b.status;
    },
  });
  check(t.get(A, at(out), { endpoint: 'data_page' }), { 'the owner still reads the output after the other tenant was refused': (r) => r.status === 200 });

  // --- an owned run with a node or port that has no stored file under its workflow id is not found.
  check(t.get(A, at({ ...out, outputId: 'no-such-port' })), { 'an output port with no stored file is 404': (r) => r.status === 404 });
  check(t.get(A, at({ ...out, nodeId: '999' })), { 'a node with no stored file is 404': (r) => r.status === 404 });
  // --- node ids outside ^[A-Za-z0-9_]{1,64}$ and NUL characters (CONTNM-182): refused with 400 before anything is
  // saved or started
  unsafeNodeKeyChecks(t, o, d, '../escape', '../escape', 'Invalid workflow');
  unsafeNodeKeyChecks(t, o, d, 'a\u0001b', 'a<U+0001>b', 'Invalid workflow');
  // A NUL is caught by the body check first (Postgres jsonb cannot store it), so the title is the body one.
  unsafeNodeKeyChecks(t, o, d, 'a\u0000b', 'a<NUL>b', 'Invalid request body', '/nodes/2/id');
  nulInBodyChecks(t, d);
  charsetBodyChecks(t, o, d);
  scheduleAndValidateChecks(t, o, d);
}

// A body sent in a declared non-UTF charset is checked for NUL in its decoded text, so the Latin-1 bytes (an `é` is
// 0xE9, not valid UTF-8) cannot hide an escaped NUL from the check. A valid Latin-1 body is still accepted and
// decoded; an unknown charset name or bytes the charset cannot decode are 400 "Invalid request body" (no pointer,
// nothing echoed), and nothing is stored.
function charsetBodyChecks(t, o, d) {
  const A = cfg.apiServer;
  const LATIN1 = 'application/json;charset=ISO-8859-1';
  const withAccent = (n) => {
    const model = workflowModel(d.runId, d.owner, n);
    model.nodes[0].data.description = 'café résumé';
    return model;
  };

  const nulModel = withAccent('latin1-nul');
  nulModel.nodes[0].data.properties.column = 'va\u0000lue';
  const nul = t.postRaw(A, '/api/v1/workflow', latin1Bytes(nulModel), LATIN1, { endpoint: 'workflow_start_latin1_nul' });
  const nulProblem = safeJson(nul.body) || {};
  check(nul, {
    'a Latin-1 start body with an é and an escaped NUL is rejected (400 problem+json)': (r) => r.status === 400 && isProblemJson(r.headers['Content-Type']),
    'the Latin-1 NUL rejection is "Invalid request body" pointing at /nodes/0/data/properties/column': () =>
      nulProblem.title === 'Invalid request body' && nulProblem.pointer === '/nodes/0/data/properties/column',
    'the Latin-1 NUL rejection contains no NUL and no workflow id': (r) => r.body.indexOf('\u0000') === -1 && nulProblem.workflowId === undefined,
  });
  noRunStored(t, o, nulModel, 'a Latin-1 body with a NUL');

  const okModel = withAccent('latin1-ok');
  const ok = t.postRaw(A, '/api/v1/workflow', latin1Bytes(okModel), LATIN1, { endpoint: 'workflow_start_latin1_ok' });
  const okId = (safeJson(ok.body) || {}).workflowId;
  check(ok, { 'a valid Latin-1 start body without NUL is accepted (200 with a workflow id)': (r) => r.status === 200 && !!okId });
  if (okId) {
    const record = waitForRecord(t, okId, (r) => !!(r.data && r.data.workflowSnapshot), 15) || {};
    const snapshotNode = (((record.data || {}).workflowSnapshot || {}).nodes || [])[0] || {};
    check(record, {
      'the stored Latin-1 workflow keeps the decoded é (not mangled bytes)': () => (snapshotNode.data || {}).description === 'café résumé',
    });
  }

  const unknownModel = workflowModel(d.runId, d.owner, 'unknown-charset');
  const unknown = t.postRaw(A, '/api/v1/workflow', JSON.stringify(unknownModel), 'application/json;charset=x-systest-no-such-charset', { endpoint: 'workflow_start_bad_charset' });
  const unknownProblem = safeJson(unknown.body) || {};
  check(unknown, {
    'a start body with an unknown charset name is 400 problem+json, not 415': (r) => r.status === 400 && isProblemJson(r.headers['Content-Type']),
    'the unknown-charset rejection is "Invalid request body" with no pointer and without the charset name': (r) =>
      unknownProblem.title === 'Invalid request body' && unknownProblem.pointer === undefined && r.body.indexOf('x-systest-no-such-charset') === -1,
  });
  noRunStored(t, o, unknownModel, 'an unknown charset name');

  // windows-1252 leaves 0x81 undefined: a strict decode refuses it instead of turning it into U+FFFD.
  const undecodableModel = workflowModel(d.runId, d.owner, 'undecodable');
  undecodableModel.nodes[0].data.description = 'x\u0081y';
  const undecodable = t.postRaw(A, '/api/v1/workflow', latin1Bytes(undecodableModel), 'application/json;charset=windows-1252', { endpoint: 'workflow_start_undecodable' });
  const undecodableProblem = safeJson(undecodable.body) || {};
  check(undecodable, {
    'a windows-1252 start body with the undefined byte 0x81 is 400 "Invalid request body" with no pointer': (r) =>
      r.status === 400 && isProblemJson(r.headers['Content-Type']) && undecodableProblem.title === 'Invalid request body' && undecodableProblem.pointer === undefined,
  });
  noRunStored(t, o, undecodableModel, 'an undecodable windows-1252 body');

  // Anything that is not JSON keeps its 415, also with a charset this server does not know; only a JSON media type
  // with an unknown charset is 400.
  check(t.postRaw(A, '/api/v1/workflow/validate', 'hello', 'text/plain', { endpoint: 'workflow_validate_text' }), {
    'a text/plain body is still 415 (only an unknown charset became 400)': (r) => r.status === 415,
  });
  check(t.postRaw(A, '/api/v1/workflow/validate', 'hello', 'text/plain;charset=klingon', { endpoint: 'workflow_validate_text_bad_charset' }), {
    'a text/plain body with an unknown charset (klingon) is 415, not 400': (r) => r.status === 415,
  });
  const klingonModel = workflowModel(d.runId, d.owner, 'klingon-charset');
  const klingon = t.postRaw(A, '/api/v1/workflow', JSON.stringify(klingonModel), 'application/json;charset=klingon', { endpoint: 'workflow_start_klingon' });
  const klingonProblem = safeJson(klingon.body) || {};
  check(klingon, {
    'a JSON start body with charset=klingon is still 400 "Invalid request body"': (r) =>
      r.status === 400 && isProblemJson(r.headers['Content-Type']) && klingonProblem.title === 'Invalid request body' && r.body.indexOf('klingon') === -1,
  });
  noRunStored(t, o, klingonModel, 'charset=klingon');
  check(t.postRaw(A, '/api/v1/workflow/validate', JSON.stringify(klingonModel), 'application/json;charset=klingon', { endpoint: 'workflow_validate_klingon' }), {
    'a JSON validate body with charset=klingon is still 400 problem+json': (r) => r.status === 400 && isProblemJson(r.headers['Content-Type']),
  });
  malformedBodyChecks(t, o, d);
}

// A body that is not valid JSON is 400 "Bad Request" with Spring's fixed detail, and the same `errors` (one entry)
// and `warnings: []` fields as every other refused workflow body. Nothing of the body is echoed back.
function malformedBodyChecks(t, o, d) {
  const A = cfg.apiServer;
  const marker = `systest-${d.runId}-malformed-marker`;
  const body = `{"name":"${marker}","nodes":[{"id":"${marker}"`;
  for (const [label, path, endpoint] of [['start', '/api/v1/workflow', 'workflow_start_malformed'], ['validate', '/api/v1/workflow/validate', 'workflow_validate_malformed']]) {
    const res = t.postRaw(A, path, body, 'application/json', { endpoint });
    const p = safeJson(res.body) || {};
    check(res, {
      [`a malformed JSON ${label} body is 400 problem+json "Bad Request"`]: (r) => r.status === 400 && isProblemJson(r.headers['Content-Type']) && p.title === 'Bad Request',
      [`the malformed ${label} rejection has one errors entry and warnings []`]: () =>
        Array.isArray(p.errors) && p.errors.length === 1 && typeof p.errors[0].message === 'string' && p.errors[0].message.length > 0 &&
        Array.isArray(p.warnings) && p.warnings.length === 0,
      [`the malformed ${label} rejection echoes no body content and no workflow id`]: (r) => r.body.indexOf(marker) === -1 && p.workflowId === undefined,
    });
  }
  noRunStored(t, o, { name: marker }, 'a malformed JSON body');
}

let unsafeKeyCount = 0;

// The fixture's source node (CreateTable, key '2') re-keyed to `key`, which is outside the node id rule. The start is
// 400 problem+json and no run record exists for the workflow afterwards (its uri is the model's name).
function unsafeNodeKeyChecks(t, o, d, key, label, title, pointer) {
  const model = rekeyNode(workflowModel(d.runId, d.owner, `unsafe-node-key-${++unsafeKeyCount}`), '2', key);
  const started = t.post(cfg.apiServer, '/api/v1/workflow', model, { endpoint: 'workflow_start_unsafe_key' });
  const problem = safeJson(started.body) || {};
  check(started, {
    [`a workflow with node key ${label} is rejected at start (400 problem+json)`]: (r) => r.status === 400 && isProblemJson(r.headers['Content-Type']),
    [`the rejection of node key ${label} is titled "${title}"`]: () => problem.title === title,
    [`the rejection of node key ${label} returns no workflow id`]: () => problem.workflowId === undefined,
  });
  if (pointer) {
    check(started, {
      [`the rejection of node key ${label} points at ${pointer} and contains no NUL`]: (r) =>
        problem.pointer === pointer && (problem.detail || '').indexOf(pointer) >= 0 && r.body.indexOf('\u0000') === -1,
    });
  } else {
    const named = (problem.errors || []).find((e) => e.node === key);
    check(started, {
      [`the rejection of node key ${label} names the node id rule for that key`]: () =>
        !!named && named.message.indexOf('is not a valid node id') >= 0 && named.message.indexOf('^[A-Za-z0-9_]{1,64}$') >= 0,
    });
  }
  noRunStored(t, o, model, `node key ${label}`);
}

// Nothing was saved: the owner lists no run for the rejected workflow's uri, and neither does the other tenant.
function noRunStored(t, o, model, label) {
  const byUri = `/api/v1/workflow-runs?filter=${encodeURIComponent(`workflowUri=="${model.name}"`)}`;
  const own = t.get(cfg.apiServer, byUri, { endpoint: 'runs_by_uri' });
  check(own, {
    [`no run is stored for the workflow with ${label} (owner lists none)`]: (r) => r.status === 200 && pageContent(safeJson(r.body)).length === 0,
  });
  check(o.get(cfg.apiServer, byUri, { endpoint: 'runs_by_uri_other' }), {
    [`no run is stored for the workflow with ${label} (other tenant lists none)`]: (r) => r.status === 200 && pageContent(safeJson(r.body)).length === 0,
  });
}

// A NUL in any string of the body (not only a node id) is 400 at start, with a JSON pointer to it and no NUL echoed.
function nulInBodyChecks(t, d) {
  const cases = [
    ['a node property value', (m) => { m.nodes[0].data.properties.column = 'va\u0000lue'; }, '/nodes/0/data/properties/column'],
    ['the workflow name', (m) => { m.name = `${m.name}\u0000x`; }, '/name'],
    ['an edge id', (m) => { m.edges[0].id = 'e\u0000x'; }, '/edges/0/id'],
  ];
  for (const [place, mutate, pointer] of cases) {
    const model = workflowModel(d.runId, d.owner, `nul-${pointer.replace(/\//g, '-')}`);
    mutate(model);
    const res = t.post(cfg.apiServer, '/api/v1/workflow', model, { endpoint: 'workflow_start_nul' });
    const problem = safeJson(res.body) || {};
    check(res, {
      [`a NUL in ${place} is rejected at start (400 problem+json)`]: (r) => r.status === 400 && isProblemJson(r.headers['Content-Type']),
      [`a NUL in ${place}: title "Invalid request body" and pointer ${pointer}`]: () => problem.title === 'Invalid request body' && problem.pointer === pointer,
      [`a NUL in ${place}: the detail names the pointer and contains no NUL`]: (r) =>
        typeof problem.detail === 'string' && problem.detail.indexOf(`'${pointer}'`) >= 0 && problem.detail.indexOf('\u0000') === -1 && r.body.indexOf('\u0000') === -1,
    });
    // The run lookup filters by the model's name, so it only makes sense when the name itself carries no NUL.
    if (model.name.indexOf('\u0000') === -1) {
      noRunStored(t, t, model, `a NUL in ${place}`);
    }
  }
}

// The same rule applies on the other paths that lead to a run: a schedule is refused (and none is stored), and
// validate reports the bad key as an error.
function scheduleAndValidateChecks(t, o, d) {
  const S = '/api/v1/workflow/schedule';
  const name = `systest-${d.runId}-bad-node-id-schedule`;
  const model = rekeyNode(workflowModel(d.runId, d.owner, 'bad-node-id-schedule'), '2', 'node-2');
  let created;
  try {
    const res = t.post(cfg.apiServer, S, { name, cronExpression: '0 0 1 1 *', continuumWorkflowModel: model }, { endpoint: 'sched_create_bad_key' });
    created = res.status >= 200 && res.status < 300 ? (safeJson(res.body) || {}).scheduleId : undefined;
    const problem = safeJson(res.body) || {};
    check(res, {
      'a schedule whose workflow has node key node-2 is rejected (400 problem+json)': (r) => r.status === 400 && isProblemJson(r.headers['Content-Type']),
      'the schedule rejection names node-2 and the node id rule': () =>
        (problem.errors || []).some((e) => e.node === 'node-2' && e.message.indexOf('is not a valid node id') >= 0),
    });
    const listed = t.get(cfg.apiServer, `${S}?name=${encodeURIComponent(name)}`, { endpoint: 'sched_list_bad_key' });
    check(listed, { 'no schedule is stored for the rejected workflow (owner lists none)': (r) => r.status === 200 && (safeJson(r.body) || []).length === 0 });
    const nulSched = t.post(cfg.apiServer, S, { name: `${name}-nul`, cronExpression: '0 0 1 1 *', continuumWorkflowModel: rekeyNode(model, 'node-2', 'a\u0000b') }, { endpoint: 'sched_create_nul' });
    const nulProblem = safeJson(nulSched.body) || {};
    check(nulSched, {
      'a schedule with a NUL in a node key is rejected (400 problem+json, pointer, no NUL)': (r) =>
        r.status === 400 && isProblemJson(r.headers['Content-Type']) && typeof nulProblem.pointer === 'string' &&
        nulProblem.pointer.indexOf('/continuumWorkflowModel/nodes/') === 0 && r.body.indexOf('\u0000') === -1,
    });
  } finally {
    if (created) {
      t.del(cfg.apiServer, `${S}/${created}`, { endpoint: 'sched_delete' });
    }
  }
  const validated = t.post(cfg.apiServer, '/api/v1/workflow/validate', model, { endpoint: 'workflow_validate_bad_key' });
  const body = safeJson(validated.body) || {};
  check(validated, {
    'validate answers 200 for a workflow with node key node-2': (r) => r.status === 200,
    'validate reports valid:false for node key node-2, naming the node id rule': () =>
      body.valid === false && (body.errors || []).some((e) => e.node === 'node-2' && e.message.indexOf('^[A-Za-z0-9_]{1,64}$') >= 0),
  });
  // Positive control: the same workflow with a valid key is accepted by validate.
  const good = t.post(cfg.apiServer, '/api/v1/workflow/validate', rekeyNode(model, 'node-2', 'node_2'), { endpoint: 'workflow_validate_good_key' });
  check(good, { 'validate reports valid:true once the key is renamed to node_2': (r) => r.status === 200 && (safeJson(r.body) || {}).valid === true });
}
