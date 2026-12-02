import test from 'node:test';
import assert from 'node:assert/strict';
import {
  flattenTree,
  isProblemJson,
  isTerminal,
  latin1Bytes,
  newRunId,
  outputsOf,
  pageContent,
  parseStoredPath,
  randomHex,
  storedReferencesOf,
  storedUnder,
  rekeyNode,
  renameWorkflow,
  safeJson,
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

test('renameWorkflow gives a fresh id and a url-safe path name without touching the fixture', () => {
  const fixture = { id: 'old', name: 'old.cwf', active: false, nodes: [{ id: '1' }], edges: [] };
  const copy = renameWorkflow(fixture, { runId: 'abc1', tenant: 'systest-abc1-a', n: 3 });
  assert.match(copy.id, /^[0-9a-f]{64}$/);
  assert.equal(copy.name, '/systest/abc1/systest-abc1-a/wf-3.cwf');
  assert.doesNotThrow(() => new URL(`file://${copy.name}`));
  assert.deepEqual(fixture, { id: 'old', name: 'old.cwf', active: false, nodes: [{ id: '1' }], edges: [] });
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
  assert.deepEqual(parseStoredPath('{remote}05063841-8adc/2/output.data.parquet'), {
    nodeId: '2',
    outputId: 'data',
  });
  assert.deepEqual(parseStoredPath('{remote}r/6/output.high.parquet').outputId, 'high');
});

test('parseStoredPath accepts a scheduled run workflow id with colons as the first segment', () => {
  assert.deepEqual(parseStoredPath('{remote}3f2a-2026-11-22T01:00:00Z/2/output.data.parquet'), { nodeId: '2', outputId: 'data' });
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
  for (const v of [undefined, null, '', 'r/2/output.data.parquet', '{remote}r/2/input.data.parquet', '{remote}r/output.data.parquet', {}]) {
    assert.equal(parseStoredPath(v), undefined, String(v));
  }
});

test('outputsOf lists every parsed output of a run record and skips junk', () => {
  const record = {
    data: {
      nodeToOutputMap: {
        2: { data: { data: '{remote}r1/2/output.data.parquet' } },
        6: { high: { data: '{remote}r1/6/output.high.parquet' }, low: { data: '{remote}r1/6/output.low.parquet' } },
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
