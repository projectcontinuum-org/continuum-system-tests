import test from 'node:test';
import assert from 'node:assert/strict';
import {
  brokenLocations,
  canonicalJson,
  executionFolderOf,
  flattenTree,
  isExecutionFolderName,
  isProblemJson,
  isTerminal,
  joinReference,
  latin1Bytes,
  newRunId,
  outputsOf,
  pageContent,
  parseStoredPath,
  randomHex,
  referenceOf,
  sameJson,
  sameMessages,
  splitReference,
  storedReferenceEntriesOf,
  withBranch,
  withOutputsRunId,
  withPortData,
  withPortStatus,
  withoutPort,
  storedReferencesOf,
  storedUnder,
  WORKFLOW_SUPPORTED_VERSION_MAX,
  WORKFLOW_SUPPORTED_VERSION_MIN,
  rekeyNode,
  renameWorkflow,
  safeJson,
  withRawVersion,
} from '../lib/util.js';

test('only final run statuses are terminal', () => {
  for (const s of ['FINISHED', 'FAILED', 'CANCELLED', 'TERMINATED']) {
    assert.equal(isTerminal(s), true, s);
  }
  for (const s of ['PENDING', 'STARTED', 'RUNNING', undefined, '']) {
    assert.equal(isTerminal(s), false, String(s));
  }
});

test('randomHex returns exactly the requested number of hex characters', () => {
  assert.match(randomHex(64), /^[0-9a-f]{64}$/);
  assert.equal(randomHex(0), '');
});

test('newRunId is short, url-safe and different on every call', () => {
  const a = newRunId();
  const b = newRunId();
  assert.match(a, /^[0-9a-z]+$/);
  assert.ok(a.length <= 16, a);
  assert.notEqual(a, b);
});

test('renameWorkflow gives the newest supported format version and a url-safe path name without touching the fixture', () => {
  // Given a fixture workflow that already carries a version, and a copy renamed for one run and tenant.
  const fixture = { version: 1, name: 'old.cwf', active: false, nodes: [{ id: '1' }], edges: [] };
  const copy = renameWorkflow(fixture, { runId: 'abc1', tenant: 'systest-abc1-a', n: 3 });
  // Then the copy has the current version, no workflow-level id, and the systest-prefixed name.
  assert.equal(copy.version, WORKFLOW_SUPPORTED_VERSION_MAX);
  assert.ok(copy.version >= WORKFLOW_SUPPORTED_VERSION_MIN);
  assert.equal(copy.id, undefined);
  assert.equal(copy.name, '/systest/abc1/systest-abc1-a/wf-3.cwf');
  assert.doesNotThrow(() => new URL(`file://${copy.name}`));
  // And the fixture itself is untouched.
  assert.deepEqual(fixture, { version: 1, name: 'old.cwf', active: false, nodes: [{ id: '1' }], edges: [] });
  copy.nodes[0].id = 'changed';
  assert.equal(fixture.nodes[0].id, '1');
});

test('withBranch adds a copy of one node under a new id, fed by an edge from another node, and leaves the model alone', () => {
  // Given a chain a -> b.
  const model = {
    name: 'chain.cwf',
    nodes: [
      { id: 'a', data: { id: 'A' }, position: { x: 0, y: 0 }, positionAbsolute: { x: 0, y: 0 } },
      { id: 'b', data: { id: 'B', inputs: { data: {} } }, position: { x: 100, y: 50 }, positionAbsolute: { x: 100, y: 50 } },
    ],
    edges: [{ type: 'BaseEdge', source: 'a', sourceHandle: 'data', target: 'b', targetHandle: 'data', id: 'reactflow__edge-adata-bdata' }],
  };
  const before = JSON.stringify(model);
  // When b is copied as c, fed by a.
  const forked = withBranch(model, { from: 'a', copyOf: 'b', newId: 'c' });
  // Then c is a copy of b with its own id and its own place, and a second edge leaves a's port for c's input.
  assert.deepEqual(forked.nodes.map((n) => n.id), ['a', 'b', 'c']);
  assert.deepEqual(forked.nodes[2].data, model.nodes[1].data);
  assert.deepEqual(forked.nodes[2].position, { x: 100, y: 270 });
  assert.deepEqual(forked.nodes[2].positionAbsolute, { x: 100, y: 270 });
  assert.deepEqual(forked.edges, [
    model.edges[0],
    { type: 'BaseEdge', source: 'a', sourceHandle: 'data', target: 'c', targetHandle: 'data', id: 'reactflow__edge-adata-cdata' },
  ]);
  // And the model is untouched, and the copy shares nothing with the node it was made from.
  assert.equal(JSON.stringify(model), before);
  forked.nodes[2].data.id = 'changed';
  assert.equal(model.nodes[1].data.id, 'B');
});

test('withBranch uses the ports it is given and refuses a model that would not change as asked', () => {
  const model = { nodes: [{ id: 'a' }, { id: 'b' }], edges: [] };
  // Ports named explicitly end up in the edge and its id; a model without positions or edges is fine.
  const forked = withBranch(model, { from: 'a', copyOf: 'b', newId: 'c', fromPort: 'out', toPort: 'in' });
  assert.deepEqual(forked.edges, [{ type: 'BaseEdge', source: 'a', sourceHandle: 'out', target: 'c', targetHandle: 'in', id: 'reactflow__edge-aout-cin' }]);
  assert.deepEqual(forked.nodes[2], { id: 'c' });
  // A missing source, a missing template and an id that is taken are all errors, never a silent no-op.
  assert.throws(() => withBranch(model, { from: 'x', copyOf: 'b', newId: 'c' }), /needs the nodes 'x' and 'b'/);
  assert.throws(() => withBranch(model, { from: 'a', copyOf: 'x', newId: 'c' }), /needs the nodes 'a' and 'x'/);
  assert.throws(() => withBranch(model, { from: 'a', copyOf: 'b', newId: 'b' }), /no node 'b'/);
});

test('pageContent reads Spring DTO pages and tolerates anything else', () => {
  assert.deepEqual(pageContent({ content: [{ a: 1 }], page: { size: 20 } }), [{ a: 1 }]);
  for (const v of [undefined, null, {}, { content: 'x' }, []]) {
    assert.deepEqual(pageContent(v), []);
  }
});

test('safeJson returns undefined instead of throwing on a non-JSON body', () => {
  assert.deepEqual(safeJson('{"a":1}'), { a: 1 });
  assert.equal(safeJson('<html>'), undefined);
  assert.equal(safeJson(''), undefined);
});

test('parseStoredPath reads node and port from a stored output reference and returns no workflow or run id', () => {
  const executionFolder = '20261203T142501123Z-6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b';
  assert.deepEqual(parseStoredPath(`{remote}05063841-8adc/2/${executionFolder}/output.data.parquet`), {
    nodeId: '2',
    outputId: 'data',
  });
  assert.deepEqual(parseStoredPath(`{remote}r/6/${executionFolder}/output.high.parquet`).outputId, 'high');
});

test('parseStoredPath accepts a scheduled run workflow id with colons as the first segment', () => {
  const executionFolder = '20261203T142501123Z-6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b';
  assert.deepEqual(parseStoredPath(`{remote}3f2a-2026-11-22T01:00:00Z/2/${executionFolder}/output.data.parquet`), { nodeId: '2', outputId: 'data' });
});

test('parseStoredPath reads node and port from a reference that names the execution folder', () => {
  // Given references in the current shape, with an execution folder between node id and file name
  const executionFolder = '20261203T142501123Z-6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b';
  // Then node and port are read, and neither the workflow id nor the execution folder is returned
  assert.deepEqual(parseStoredPath(`{remote}05063841-8adc/2/${executionFolder}/output.data.parquet`), { nodeId: '2', outputId: 'data' });
  // A scheduled run's workflow id contains colons; it is still only the first segment
  assert.deepEqual(parseStoredPath(`{remote}3f2a-2026-11-22T01:00:00Z/2/${executionFolder}/output.high.parquet`), { nodeId: '2', outputId: 'high' });
});

test('parseStoredPath rejects a reference without the execution folder as malformed', () => {
  // Only the current 4-segment shape is valid; the 3-segment shape an earlier build wrote is no longer recognised.
  assert.equal(parseStoredPath('{remote}05063841-8adc/2/output.data.parquet'), undefined);
  assert.equal(parseStoredPath('{remote}r/6/output.high.parquet'), undefined);
  assert.equal(parseStoredPath('{remote}3f2a-2026-11-22T01:00:00Z/2/output.data.parquet'), undefined);
});

test('parseStoredPath rejects a reference with more segments than the current shape', () => {
  // Five segments after {remote} is not the current shape
  assert.equal(parseStoredPath('{remote}w/2/a/b/output.data.parquet'), undefined);
  assert.equal(parseStoredPath('{remote}w/2//f/output.data.parquet'), undefined);
});

test('storedUnder is true only for a reference under {remote}<workflowId>/', () => {
  assert.equal(storedUnder('{remote}wf-1/2/output.data.parquet', 'wf-1'), true);
  assert.equal(storedUnder('{remote}wf-10/2/output.data.parquet', 'wf-1'), false);
  assert.equal(storedUnder('{remote}run-9/2/output.data.parquet', 'wf-1'), false);
  assert.equal(storedUnder('wf-1/2/output.data.parquet', 'wf-1'), false);
  assert.equal(storedUnder('{remote}wf-1/2/output.data.parquet', ''), false);
  assert.equal(storedUnder(undefined, 'wf-1'), false);
});

test('storedReferencesOf lists every {remote} reference of a run record, including ones parseStoredPath rejects', () => {
  const record = {
    data: {
      nodeToOutputMap: {
        2: { data: { data: '{remote}w/2/output.data.parquet' } },
        6: { odd: { data: '{remote}w/6/odd-name' }, err: { data: { message: 'x' } } },
        7: { data: { data: 'not-a-path' } },
      },
    },
  };
  assert.deepEqual(storedReferencesOf(record).sort(), ['{remote}w/2/output.data.parquet', '{remote}w/6/odd-name']);
  for (const v of [undefined, {}, { data: {} }, { data: { nodeToOutputMap: null } }]) {
    assert.deepEqual(storedReferencesOf(v), []);
  }
});

test('parseStoredPath rejects anything that is not a stored output reference', () => {
  for (const v of [undefined, null, '', 'r/2/f/output.data.parquet', '{remote}r/2/f/input.data.parquet', '{remote}r/2/output.data.parquet', '{remote}r/output.data.parquet', {}]) {
    assert.equal(parseStoredPath(v), undefined, String(v));
  }
});

test('outputsOf lists every parsed output of a run record and skips junk', () => {
  const f = '20261203T142501123Z-6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b';
  const record = {
    data: {
      nodeToOutputMap: {
        2: { data: { data: `{remote}r1/2/${f}/output.data.parquet` } },
        6: { high: { data: `{remote}r1/6/${f}/output.high.parquet` }, low: { data: `{remote}r1/6/${f}/output.low.parquet` } },
        7: { data: { data: 'not-a-path' } },
      },
    },
  };
  assert.deepEqual(
    outputsOf(record).map((o) => `${o.nodeId}/${o.outputId}`).sort(),
    ['2/data', '6/high', '6/low'],
  );
  for (const v of [undefined, {}, { data: {} }, { data: { nodeToOutputMap: null } }]) {
    assert.deepEqual(outputsOf(v), []);
  }
});

test('flattenTree walks nested children', () => {
  const tree = [{ id: 'a', children: [{ id: 'b' }, { id: 'c', children: [{ id: 'd' }] }] }, { id: 'e', children: null }];
  assert.deepEqual(flattenTree(tree).map((i) => i.id), ['a', 'b', 'c', 'd', 'e']);
  assert.deepEqual(flattenTree(undefined), []);
});

test('isProblemJson recognises the api-server error content type', () => {
  assert.equal(isProblemJson('application/problem+json'), true);
  assert.equal(isProblemJson('application/problem+json;charset=UTF-8'), true);
  assert.equal(isProblemJson('application/json'), false);
  assert.equal(isProblemJson(undefined), false);
});

test('rekeyNode renames one node and both ends of its edges without touching the input', () => {
  const model = {
    nodes: [{ id: '2' }, { id: '3' }],
    edges: [{ source: '2', target: '3' }, { source: '3', target: '2' }, { source: '3', target: '4' }],
  };
  const copy = rekeyNode(model, '2', '../escape');
  assert.deepEqual(copy.nodes.map((n) => n.id), ['../escape', '3']);
  assert.deepEqual(copy.edges, [
    { source: '../escape', target: '3' },
    { source: '3', target: '../escape' },
    { source: '3', target: '4' },
  ]);
  assert.equal(model.nodes[0].id, '2');
  assert.equal(model.edges[0].source, '2');
  assert.throws(() => rekeyNode(model, '9', 'x'), /no node '9'/);
});

test('latin1Bytes writes one byte per character, keeps NUL as a JSON escape and refuses non-Latin-1', () => {
  const bytes = [...new Uint8Array(latin1Bytes({ d: 'caf\u00e9', s: 'a\u0000b' }))];
  const text = '{"d":"caf\u00e9","s":"a\\u0000b"}';
  assert.deepEqual(bytes, [...text].map((c) => c.charCodeAt(0)));
  assert.equal(bytes.includes(0xe9), true);
  assert.equal(bytes.includes(0x00), false);
  assert.throws(() => latin1Bytes({ x: '\u20ac' }), /U\+20AC has no ISO-8859-1 byte/);
});

test('withRawVersion writes the version token exactly as given and changes nothing else', () => {
  const model = { version: 1, name: '/systest/r/t/wf-1.cwf', nodes: [{ id: '2' }], edges: [] };
  // The tokens JSON.stringify cannot write: 1.0 and 1e0 print as 1, and a string, boolean, null, array or object
  // must reach the wire in the shape the server has to refuse.
  for (const token of ['1.9', '1.0', '1e0', '"1"', 'true', 'null', '[]', '{}', '2147483648']) {
    const text = withRawVersion(model, token);
    assert.ok(text.includes(`"version":${token}`), `${token} is written as is: ${text}`);
    // Putting a plain 1 back gives the original model, so only the version member differs.
    assert.deepEqual(JSON.parse(text.replace(`"version":${token}`, '"version":1')), model, token);
  }
});

test('withRawVersion adds the version member when the model has none and leaves its input untouched', () => {
  const model = { name: 'n' };
  assert.equal(withRawVersion(model, '1.0'), '{"name":"n","version":1.0}');
  assert.equal('version' in model, false);
});

test('withRawVersion copies a token such as "$&" literally and refuses a model that holds its placeholder text', () => {
  assert.equal(withRawVersion({ name: 'n' }, '"$&"'), '{"name":"n","version":"$&"}');
  assert.throws(() => withRawVersion({ name: '__RAW_VERSION_TOKEN__' }, '1.0'), /must not contain/);
});

test('isExecutionFolderName accepts <yyyyMMdd>T<HHmmssSSS>Z-<uuid v4> and nothing else', () => {
  assert.equal(isExecutionFolderName('20261203T142501123Z-6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b'), true);
  for (const bad of [
    '', '.', '..', 'a/b',
    '20261203T142501123Z-6F1C2A3B-4D5E-4F60-8A7B-9C0D1E2F3A4B', // upper-case uuid
    '20261203T14:25:01.123Z-6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b', // colons
    '20261203T142501123-6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b', // no Z
    '20261203T142501123Z-6f1c2a3b-4d5e-1f60-8a7b-9c0d1e2f3a4b', // uuid v1
    '20261203T142501123Z', // no uuid
    undefined, 42,
  ]) {
    assert.equal(isExecutionFolderName(bad), false, String(bad));
  }
});

test('executionFolderOf returns the folder of a reference in the current shape for that workflow and node', () => {
  const folder = '20261203T142501123Z-6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b';
  assert.equal(executionFolderOf(`{remote}wf-1/n1/${folder}/output.data.parquet`, 'wf-1', 'n1'), folder);
  // A scheduled run's workflow id has colons
  assert.equal(executionFolderOf(`{remote}s-2026-11-22T01:00:00Z/n1/${folder}/output.high.parquet`, 's-2026-11-22T01:00:00Z', 'n1'), folder);
});

test('executionFolderOf is undefined for a reference without the execution folder, another run or node, or a malformed folder', () => {
  const folder = '20261203T142501123Z-6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b';
  // A reference without the execution folder is not the current shape and gives no folder
  assert.equal(executionFolderOf('{remote}wf-1/n1/output.data.parquet', 'wf-1', 'n1'), undefined);
  assert.equal(executionFolderOf(`{remote}wf-10/n1/${folder}/output.data.parquet`, 'wf-1', 'n1'), undefined);
  assert.equal(executionFolderOf(`{remote}wf-1/n2/${folder}/output.data.parquet`, 'wf-1', 'n1'), undefined);
  assert.equal(executionFolderOf('{remote}wf-1/n1/not-a-folder/output.data.parquet', 'wf-1', 'n1'), undefined);
  assert.equal(executionFolderOf(`{remote}wf-1/n1/${folder}/x/output.data.parquet`, 'wf-1', 'n1'), undefined);
  assert.equal(executionFolderOf(`{remote}wf-1/n1/${folder}/input.data.parquet`, 'wf-1', 'n1'), undefined);
  assert.equal(executionFolderOf(`wf-1/n1/${folder}/output.data.parquet`, 'wf-1', 'n1'), undefined);
  assert.equal(executionFolderOf(undefined, 'wf-1', 'n1'), undefined);
});

test('storedReferenceEntriesOf lists node, port and reference of every {remote} reference', () => {
  const record = {
    data: {
      nodeToOutputMap: {
        a: { data: { data: '{remote}w/a/f/output.data.parquet' }, $variable: { data: { x: 1 } } },
        b: { $error: { data: 'boom' } },
      },
    },
  };
  assert.deepEqual(storedReferenceEntriesOf(record), [{ nodeId: 'a', outputId: 'data', reference: '{remote}w/a/f/output.data.parquet' }]);
  assert.deepEqual(storedReferenceEntriesOf(undefined), []);
});

test('withOutputsRunId swaps the run id of table locations only and leaves the input untouched', () => {
  const src = { a: { data: { data: '{remote}w1/a/f/output.data.parquet' }, $variable: { data: { x: 1 } } } };
  const out = withOutputsRunId(src, 'other');
  assert.equal(out.a.data.data, '{remote}other/a/f/output.data.parquet');
  assert.deepEqual(out.a.$variable, { data: { x: 1 } });
  assert.equal(src.a.data.data, '{remote}w1/a/f/output.data.parquet');
  assert.deepEqual(withOutputsRunId(undefined, 'x'), {});
});

test('withOutputsRunId writes a $ in the run id as it is, never as a replacement pattern', () => {
  const src = { a: { data: { data: '{remote}w1/a/f/output.data.parquet' } } };
  for (const id of ['a$&b', 'a$1b', 'a$$b', 'a$`b', "a$'b", '$&', 'x$']) {
    assert.equal(withOutputsRunId(src, id).a.data.data, `{remote}${id}/a/f/output.data.parquet`, id);
  }
});

test('withPortData replaces the data of one port, copies the rest and rejects a node or port that is not there', () => {
  const src = { a: { data: { data: 'old', status: 'SUCCESS' }, $variable: { data: { x: 1 } } } };
  const out = withPortData(src, 'a', 'data', 'new');
  assert.equal(out.a.data.data, 'new');
  assert.equal(out.a.data.status, 'SUCCESS');
  assert.deepEqual(out.a.$variable, { data: { x: 1 } });
  assert.equal(src.a.data.data, 'old');
  assert.deepEqual(withPortData(src, 'a', 'data', { rows: 1 }).a.data.data, { rows: 1 });
  assert.throws(() => withPortData(src, 'b', 'data', 'x'), /no cached output 'data' for node 'b'/);
  assert.throws(() => withPortData(src, 'a', 'low', 'x'), /no cached output 'low' for node 'a'/);
});

test('withoutPort drops one port of one node, copies the rest and rejects a node or port that is not there', () => {
  const src = { a: { data: { data: 'old', status: 'SUCCESS' }, $variable: { data: { x: 1 } } }, b: { data: { data: 'b' } } };
  const out = withoutPort(src, 'a', 'data');
  // the other port and the other node stay as they were, and the source is not changed
  assert.deepEqual(Object.keys(out.a), ['$variable']);
  assert.deepEqual(out.a.$variable, { data: { x: 1 } });
  assert.deepEqual(out.b, { data: { data: 'b' } });
  assert.deepEqual(Object.keys(src.a), ['data', '$variable']);
  assert.throws(() => withoutPort(src, 'c', 'data'), /no cached output 'data' for node 'c'/);
  assert.throws(() => withoutPort(src, 'a', 'low'), /no cached output 'low' for node 'a'/);
});

test('withPortStatus sets the status of one port, copies the rest and rejects a node or port that is not there', () => {
  const src = { a: { data: { data: 'old', status: 'SUCCESS' }, $variable: { data: { x: 1 } } } };
  const out = withPortStatus(src, 'a', 'data', 'FAILED');
  assert.equal(out.a.data.status, 'FAILED');
  assert.equal(out.a.data.data, 'old');
  assert.deepEqual(out.a.$variable, { data: { x: 1 } });
  assert.equal(src.a.data.status, 'SUCCESS');
  assert.throws(() => withPortStatus(src, 'b', 'data', 'FAILED'), /no cached output 'data' for node 'b'/);
  assert.throws(() => withPortStatus(src, 'a', 'low', 'FAILED'), /no cached output 'low' for node 'a'/);
});

test('referenceOf is the stored table reference of one node port, the data port by default', () => {
  const record = {
    data: {
      nodeToOutputMap: {
        n: { data: { data: '{remote}w/n/f/output.data.parquet' }, high: { data: '{remote}w/n/f/output.high.parquet' }, $variable: { data: { x: 1 } } },
        m: { $error: { data: 'boom' } },
      },
    },
  };
  assert.equal(referenceOf(record, 'n'), '{remote}w/n/f/output.data.parquet');
  assert.equal(referenceOf(record, 'n', 'high'), '{remote}w/n/f/output.high.parquet');
  // a flow variable object is no reference, a missing port or node has none, and neither has a missing record
  assert.equal(referenceOf(record, 'n', '$variable'), undefined);
  assert.equal(referenceOf(record, 'n', 'low'), undefined);
  assert.equal(referenceOf(record, 'm'), undefined);
  assert.equal(referenceOf(record, 'zz'), undefined);
  assert.equal(referenceOf(undefined, 'n'), undefined);
});

test('splitReference and joinReference are inverse for the four-segment shape and split nothing else', () => {
  const reference = '{remote}wf-1/n2/20261203T142501123Z-6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b/output.data.parquet';
  assert.deepEqual(splitReference(reference), {
    workflowId: 'wf-1',
    nodeId: 'n2',
    folder: '20261203T142501123Z-6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b',
    file: 'output.data.parquet',
  });
  assert.equal(joinReference(splitReference(reference)), reference);
  // it only splits: empty and dot parts come back as they are
  assert.deepEqual(splitReference('{remote}../n//output.x.parquet'), { workflowId: '..', nodeId: 'n', folder: '', file: 'output.x.parquet' });
  for (const other of ['{remote}a/b/c', '{remote}a/b/c/d/e', 'a/b/c/d', '{REMOTE}a/b/c/d', '/{remote}a/b/c/d', undefined]) {
    assert.equal(splitReference(other), undefined, String(other));
  }
});

/**
 * The rules of the platform for a cached table location, one function per rule, applied in the platform's order: the
 * prefix, then exactly four segments, then the segments. Returns the names of the rules a location breaks (the later
 * rules only when the shape allows them to be applied). A variant that isolates one rule breaks exactly one.
 */
function brokenRules(location, nodeId, port) {
  if (!location.startsWith('{remote}')) {
    return ['prefix'];
  }
  const segments = location.substring('{remote}'.length).split('/');
  if (segments.length !== 4) {
    return ['four segments'];
  }
  const [workflowId, locationNode, folder, file] = segments;
  const allowed = (id, pattern) => pattern.test(id) && id !== '.' && !id.includes('..');
  const broken = [];
  if (!allowed(workflowId, /^[A-Za-z0-9._:-]{1,255}$/)) {
    broken.push('workflow id');
  }
  if (locationNode !== nodeId) {
    broken.push('node id equals the key');
  }
  if (!allowed(folder, /^[A-Za-z0-9._-]{1,255}$/)) {
    broken.push('execution folder');
  }
  if (file !== `output.${port}.parquet`) {
    broken.push('file name');
  }
  return broken;
}

test('brokenLocations: every variant of a valid reference breaks exactly one rule of the location format', () => {
  const valid = '{remote}wf-1/2/20261203T142501123Z-6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b/output.data.parquet';
  assert.deepEqual(brokenRules(valid, '2', 'data'), []);
  const variants = brokenLocations(valid, '3');
  assert.ok(variants.length >= 20);
  assert.equal(new Set(variants.map(([name]) => name)).size, variants.length, 'every variant has its own description');
  assert.equal(new Set(variants.map(([, location]) => location)).size, variants.length, 'every variant is a different text');
  for (const [name, location] of variants) {
    assert.notEqual(location, valid, name);
    assert.equal(brokenRules(location, '2', 'data').length, 1, `${name}: ${JSON.stringify(location)} breaks ${JSON.stringify(brokenRules(location, '2', 'data'))}`);
  }
});

test('brokenLocations puts each problem exactly where it says', () => {
  const valid = '{remote}wf-1/2/f-1/output.data.parquet';
  const by = Object.fromEntries(brokenLocations(valid, '3').map(([name, location]) => [name, location]));
  assert.equal(by['with ".." as the execution folder'], '{remote}wf-1/2/../output.data.parquet');
  assert.equal(by['with ".." as the workflow id'], '{remote}../2/f-1/output.data.parquet');
  assert.equal(by['with "." as the execution folder'], '{remote}wf-1/2/./output.data.parquet');
  assert.equal(by['with an empty execution folder'], '{remote}wf-1/2//output.data.parquet');
  assert.equal(by['with an empty workflow id'], '{remote}/2/f-1/output.data.parquet');
  assert.equal(by['with a slash before the workflow id'], '{remote}/wf-1/2/f-1/output.data.parquet');
  assert.equal(by['with a slash before the prefix'], '/{remote}wf-1/2/f-1/output.data.parquet');
  assert.equal(by['with a backslash in the execution folder'], '{remote}wf-1/2/f-1\\x/output.data.parquet');
  assert.equal(by['with backslashes as the separators'], '{remote}wf-1\\2\\f-1\\output.data.parquet');
  assert.equal(by['with "%2e%2e" as the execution folder'], '{remote}wf-1/2/%2e%2e/output.data.parquet');
  assert.equal(by['with a newline after the file name'], '{remote}wf-1/2/f-1/output.data.parquet\n');
  assert.equal(by['with a newline after the execution folder'], '{remote}wf-1/2/f-1\n/output.data.parquet');
  assert.equal(by['with the prefix twice'], '{remote}{remote}wf-1/2/f-1/output.data.parquet');
  assert.equal(by['with an upper-case prefix'], '{REMOTE}wf-1/2/f-1/output.data.parquet');
  assert.equal(by['with a space before the prefix'], ' {remote}wf-1/2/f-1/output.data.parquet');
  assert.equal(by['without the prefix'], 'wf-1/2/f-1/output.data.parquet');
  assert.equal(by['with a colon in the execution folder'], '{remote}wf-1/2/f-1:x/output.data.parquet');
  assert.equal(by['with a space in the workflow id'], '{remote}wf-1 x/2/f-1/output.data.parquet');
  assert.equal(by['with a workflow id of 256 characters'], `{remote}${'a'.repeat(256)}/2/f-1/output.data.parquet`);
  assert.equal(by['with too few segments'], '{remote}wf-1/2/output.data.parquet');
  assert.equal(by['with too many segments'], '{remote}wf-1/2/f-1/x/output.data.parquet');
  assert.equal(by['naming another node than its key'], '{remote}wf-1/3/f-1/output.data.parquet');
  assert.equal(by['naming another port than its key'], '{remote}wf-1/2/f-1/output.other.parquet');
  assert.equal(by['with another file extension'], '{remote}wf-1/2/f-1/output.data.csv');
  assert.equal(by['with a file name that is not output.<port>.parquet'], '{remote}wf-1/2/f-1/data.parquet');
  assert.equal(by['with an empty file name'], '{remote}wf-1/2/f-1/');
});

test('brokenLocations refuses a reference that is not valid, or a node that is not another one', () => {
  assert.throws(() => brokenLocations('{remote}wf/2/f/output.data.parquet', '2'), /other than '2'/);
  for (const bad of ['{remote}wf/2/output.data.parquet', '{remote}/2/f/output.data.parquet', '{remote}wf/2/f/data.parquet', 'wf/2/f/output.data.parquet', undefined]) {
    assert.throws(() => brokenLocations(bad, '3'), /needs a valid stored reference/, String(bad));
  }
});

test('sameMessages compares two lists as a multiset of texts: any order, same count, same texts', () => {
  assert.equal(sameMessages(['b', 'a'], ['a', 'b']), true);
  assert.equal(sameMessages([], []), true);
  assert.equal(sameMessages(['a'], ['a', 'a']), false);
  assert.equal(sameMessages(['a', 'a'], ['a', 'b']), false);
  assert.equal(sameMessages(['a'], ['A']), false);
  assert.equal(sameMessages(undefined, []), false);
  assert.equal(sameMessages([], null), false);
  // it does not reorder its arguments
  const given = ['b', 'a'];
  sameMessages(given, ['a', 'b']);
  assert.deepEqual(given, ['b', 'a']);
});

test('sameJson compares two JSON values whatever the order of the keys, and nothing else loosely', () => {
  const entry = { data: { 'a.b': 1, 'c.d': { x: [1, { q: 2, p: 1 }], y: null } }, status: 'SUCCESS', tableSpec: [] };
  const reordered = { tableSpec: [], status: 'SUCCESS', data: { 'c.d': { y: null, x: [1, { p: 1, q: 2 }] }, 'a.b': 1 } };
  assert.equal(sameJson(entry, reordered), true);
  assert.equal(canonicalJson({ b: 1, a: 2 }), '{"a":2,"b":1}');
  // the order of a list is part of its value
  assert.equal(sameJson({ x: [1, 2] }, { x: [2, 1] }), false);
  // a changed value, a missing key, an extra key, another type
  assert.equal(sameJson({ a: 1 }, { a: 2 }), false);
  assert.equal(sameJson({ a: 1 }, {}), false);
  assert.equal(sameJson({ a: 1 }, { a: 1, b: 1 }), false);
  assert.equal(sameJson({ a: 1 }, { a: '1' }), false);
  assert.equal(sameJson({ a: null }, { a: 0 }), false);
  assert.equal(sameJson({}, []), false);
  // a missing value is not equal to anything that exists, null included, and equal to another missing value
  assert.equal(sameJson(undefined, null), false);
  assert.equal(sameJson(undefined, {}), false);
  assert.equal(sameJson(undefined, undefined), true);
  assert.equal(sameJson('a', 'a'), true);
  assert.equal(sameJson(1, 1.0), true);
});
