import test from 'node:test';
import assert from 'node:assert/strict';
import {
  executionFolderOf,
  flattenTree,
  isExecutionFolderName,
  isProblemJson,
  isTerminal,
  latin1Bytes,
  newRunId,
  outputsOf,
  pageContent,
  parseStoredPath,
  randomHex,
  storedReferenceEntriesOf,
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
