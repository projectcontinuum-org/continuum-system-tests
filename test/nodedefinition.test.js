import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AVAILABILITY_MAX_ID_LENGTH,
  AVAILABILITY_MAX_IDS,
  AVAILABILITY_STATUSES,
  REGISTERED_NODE_FIELDS,
  distinctInOrder,
  expectedAvailability,
  isFilledText,
  isPlainObject,
  portProblems,
  registeredDifferenceWarnings,
  registeredFieldsOf,
  unregisteredIds,
} from '../lib/nodedefinition.js';

test('the availability limits and statuses are the documented ones', () => {
  assert.equal(AVAILABILITY_MAX_IDS, 500);
  assert.equal(AVAILABILITY_MAX_ID_LENGTH, 500);
  assert.deepEqual(AVAILABILITY_STATUSES, ['LIVE', 'EXPIRED', 'UNKNOWN']);
});

test('isPlainObject accepts objects only, isFilledText accepts a visible text only', () => {
  assert.equal(isPlainObject({}), true);
  for (const value of [null, undefined, [], 'x', 1, true]) {
    assert.equal(isPlainObject(value), false, String(value));
  }
  assert.equal(isFilledText('a'), true);
  for (const value of ['', '  ', null, undefined, 1, {}]) {
    assert.equal(isFilledText(value), false, String(value));
  }
});

test('registeredFieldsOf picks the registry-owned fields, an absent one as null, and leaves instance state out', () => {
  const picked = registeredFieldsOf({
    id: 'a.B',
    nodeModel: 'a.B',
    title: 'B',
    inputs: null,
    outputs: { data: { name: 'out', contentType: 'x/y' } },
    properties: { p: 1 },
    status: 'SUCCESS',
    nodeProgress: { message: 'm' },
    retryOptions: { maximumAttempts: 3 },
  });
  assert.deepEqual(Object.keys(picked), REGISTERED_NODE_FIELDS);
  assert.equal(picked.subTitle, null);
  assert.equal(picked.propertiesSchema, null);
  assert.equal(picked.inputs, null);
  assert.deepEqual(picked.properties, { p: 1 });
  assert.equal('status' in picked, false);
  assert.equal('retryOptions' in picked, false);
  assert.deepEqual(registeredFieldsOf(undefined), registeredFieldsOf({}));
});

test('portProblems accepts absent and well-formed ports and names every broken one', () => {
  assert.deepEqual(portProblems(null), []);
  assert.deepEqual(portProblems(undefined), []);
  assert.deepEqual(portProblems({}), []);
  assert.deepEqual(portProblems({ data: { name: 'table', contentType: 'text/plain' } }), []);
  assert.deepEqual(portProblems([]), ['the ports are not an object']);
  assert.deepEqual(portProblems('x'), ['the ports are not an object']);
  const problems = portProblems({ good: { name: 'n', contentType: 'c' }, noName: { contentType: 'c' }, noType: { name: 'n' }, blank: { name: ' ', contentType: 'c' }, notObject: 1 });
  assert.deepEqual(problems.map((p) => p.split("'")[1]), ['noName', 'noType', 'blank', 'notObject']);
});

test('distinctInOrder keeps the first sighting of each id and its position', () => {
  assert.deepEqual(distinctInOrder(['b', 'a', 'b', 'c', 'a']), ['b', 'a', 'c']);
  assert.deepEqual(distinctInOrder([]), []);
});

test('expectedAvailability answers once per distinct id, in first-asked order, with the status that id has', () => {
  const statuses = { live: 'LIVE', gone: 'EXPIRED' };
  const answer = expectedAvailability(['nobody', 'live', 'nobody', 'gone', 'live'], (id) => statuses[id] || 'UNKNOWN');
  assert.deepEqual(answer, [
    { nodeId: 'nobody', status: 'UNKNOWN' },
    { nodeId: 'live', status: 'LIVE' },
    { nodeId: 'gone', status: 'EXPIRED' },
  ]);
  assert.deepEqual(expectedAvailability([], () => 'LIVE'), []);
});

test('unregisteredIds makes the asked number of different, sortable ids', () => {
  const ids = unregisteredIds('x.', 501);
  assert.equal(ids.length, 501);
  assert.equal(new Set(ids).size, 501);
  assert.equal(ids[0], 'x.0000');
  assert.equal(ids[500], 'x.0500');
  assert.deepEqual(unregisteredIds('x.', 0), []);
});

test('registeredDifferenceWarnings picks only the warnings that say the node differs from the registered one', () => {
  const report = {
    warnings: [
      { message: "Node '6': input port 'data' has no incoming edge. The node is skipped at run time." },
      { message: "Node '6': the submitted output ports differ from the registered node 'a.B'. The registered definition was used." },
      { message: "Node '6': the submitted propertiesSchema differ from the registered node 'a.B'. Reopen the workflow." },
      {},
    ],
  };
  assert.equal(registeredDifferenceWarnings(report).length, 2);
  assert.deepEqual(registeredDifferenceWarnings({ warnings: [] }), []);
  assert.deepEqual(registeredDifferenceWarnings({}), []);
  assert.deepEqual(registeredDifferenceWarnings(undefined), []);
});
