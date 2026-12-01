import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FEATURE_BASE_PREFIX,
  categoriesHeldOnlyBy,
  differingIds,
  expiryDeadlineMs,
  featureBaseNodeIds,
  formatSummary,
  hideDeadlineMs,
  isFeatureBase,
  missingFrom,
  observe,
  parseTiming,
  pollUntil,
  renewalWindowMs,
  returnDeadlineMs,
  searchSnapshot,
  snapshotTree,
} from '../lib/registry.js';
import { PROBE_CATEGORY, PROBE_NODE_ID, PROBE_TASK_QUEUE, probeManifest, probeMessage, probeSchema } from '../lib/registryprobe.js';

const node = (id) => ({ id, type: 'NODE', name: id });
const category = (id) => ({ id, type: 'CATEGORY', name: id, hasChildren: true });

/** A fake palette: `tree[parentId]` lists the items below that category. */
const readerOf = (tree) => (parentId) => tree[parentId] || [];

/** A virtual clock: sleeping advances it, so polling tests run instantly. */
function virtualClock() {
  let nowMs = 1000;
  return { now: () => nowMs, sleep: (ms) => { nowMs += ms; }, advance: (ms) => { nowMs += ms; } };
}

const FB = `${FEATURE_BASE_PREFIX}analytics.node.CreateTableNodeModel`;
const FB2 = `${FEATURE_BASE_PREFIX}text.node.TextNormalizerNodeModel`;
const LOOP = 'org.projectcontinuum.core.builtin.Loop';

test('snapshotTree walks every category and remembers the category that lists each node', () => {
  // Given a fake palette with nested categories and a root-level node; when it is walked from the root;
  // then every node is recorded with the category that lists it and every category is collected.
  const tree = {
    '': [category('Analytics'), category('Flow Control'), node('root.Node')],
    Analytics: [category('Analytics/Data'), node(FB)],
    'Analytics/Data': [node(FB2)],
    'Flow Control': [node(LOOP)],
  };
  const palette = snapshotTree(readerOf(tree));
  assert.deepEqual(palette.nodes, { 'root.Node': '', [FB]: 'Analytics', [FB2]: 'Analytics/Data', [LOOP]: 'Flow Control' });
  assert.deepEqual(palette.categories, ['Analytics', 'Analytics/Data', 'Flow Control']);
});

test('snapshotTree stops at a category it has already seen and at the maximum depth', () => {
  // Given a palette where a category lists itself, and another that nests four levels deep; when walked (the second
  // time with a depth limit of 2); then the loop ends, and nodes below the limit are not reached.
  const loop = { '': [category('A')], A: [category('A'), node(FB)] };
  assert.deepEqual(snapshotTree(readerOf(loop)).categories, ['A']);
  const deep = { '': [category('A')], A: [category('B')], B: [category('C')], C: [node(FB)] };
  assert.deepEqual(snapshotTree(readerOf(deep), { maxDepth: 2 }).nodes, {});
  assert.deepEqual(snapshotTree(readerOf(deep)).nodes, { [FB]: 'C' });
});

test('snapshotTree does not swallow a reader failure: an unreachable server is not an empty palette', () => {
  // Given a reader that throws (the api-server answered 503); when the palette is walked; then the error reaches
  // the caller instead of producing an empty palette.
  const failing = () => { throw new Error('children answered HTTP 503'); };
  assert.throws(() => snapshotTree(failing), /503/);
});

test('snapshotTree of an empty palette is empty', () => {
  // Given a palette with no items; when it is walked; then there are no nodes and no categories.
  assert.deepEqual(snapshotTree(readerOf({})), { nodes: {}, categories: [] });
});

test('searchSnapshot separates the matched nodes from the categories of their path', () => {
  // Given a search answer with a node nested under two categories (and an undefined answer); when it is summarised;
  // then the node ids and the category ids are listed separately, and nothing is returned for no answer.
  const answer = [{ ...category('Analytics'), children: [{ ...category('Analytics/Data'), children: [node(FB)] }] }];
  assert.deepEqual(searchSnapshot(answer), { nodeIds: [FB], categoryIds: ['Analytics', 'Analytics/Data'] });
  assert.deepEqual(searchSnapshot(undefined), { nodeIds: [], categoryIds: [] });
});

test('isFeatureBase and featureBaseNodeIds pick only feature-base nodes', () => {
  // Given a feature-base node id and the Loop id; when they are classified; then only the feature-base node counts.
  assert.equal(isFeatureBase(FB), true);
  assert.equal(isFeatureBase(LOOP), false);
  assert.deepEqual(featureBaseNodeIds({ nodes: { [FB]: 'A', [LOOP]: 'Flow Control' }, categories: [] }), [FB]);
});

test('categoriesHeldOnlyBy lists the categories whose whole subtree belongs to the predicate', () => {
  // Given categories where some hold only feature-base nodes, one holds the Loop and one mixes both; when asked which
  // categories are held only by feature-base nodes; then only the pure ones are listed.
  const palette = {
    nodes: { [FB]: 'Analytics', [FB2]: 'Analytics/Data', [LOOP]: 'Flow Control', 'other.Node': 'Mixed', [`${FEATURE_BASE_PREFIX}x.Y`]: 'Mixed' },
    categories: ['Analytics', 'Analytics/Data', 'Flow Control', 'Mixed'],
  };
  assert.deepEqual(categoriesHeldOnlyBy(palette, isFeatureBase), ['Analytics', 'Analytics/Data']);
});

test('categoriesHeldOnlyBy counts a nested node for the parent category and ignores empty categories and name prefixes', () => {
  // Given a node three levels deep, a category whose name merely starts like another, and an empty category;
  // when asked for categories held only by feature-base nodes; then the ancestors of the deep node are listed, and
  // the look-alike and the empty category are not.
  const palette = {
    nodes: { [FB]: 'Analytics/Data/Deep', 'other.Node': 'Analytics Extra' },
    categories: ['Analytics', 'Analytics/Data', 'Analytics/Data/Deep', 'Analytics Extra', 'Empty'],
  };
  assert.deepEqual(categoriesHeldOnlyBy(palette, isFeatureBase), ['Analytics', 'Analytics/Data', 'Analytics/Data/Deep']);
});

test('missingFrom returns what is expected but absent', () => {
  // Given expected and actual lists; when comparing them; then only the expected entries that are not actual remain.
  assert.deepEqual(missingFrom(['a', 'b', 'c'], ['b']), ['a', 'c']);
  assert.deepEqual(missingFrom(['a'], ['a', 'z']), []);
  assert.deepEqual(missingFrom([], ['a']), []);
});

test('differingIds finds changed, added and removed entries', () => {
  // Given two id-to-value maps that differ by a changed, an added and a removed id; when compared; then those ids
  // (and only those) are returned.
  assert.deepEqual(differingIds({ a: '1', b: '2' }, { a: '1', b: '2' }), []);
  assert.deepEqual(differingIds({ a: '1', b: '2' }, { a: '1', b: '3', c: '4' }).sort(), ['b', 'c']);
  assert.deepEqual(differingIds({ a: '1' }, {}), ['a']);
});

test('pollUntil returns as soon as the condition holds and reports the time it took', () => {
  // Given a read that returns 1, 2, 3 on successive calls and a virtual clock; when polling until the value is 3;
  // then it stops at the third read after two one-second waits.
  const clock = virtualClock();
  let reads = 0;
  const result = pollUntil({ read: () => ++reads, isDone: (v) => v === 3, timeoutMs: 10000, intervalMs: 1000, now: clock.now, sleep: clock.sleep });
  assert.deepEqual(result, { done: true, value: 3, elapsedMs: 2000, attempts: 3 });
});

test('pollUntil gives up at the deadline after one last read', () => {
  // Given a condition that never holds and a 2.5 s timeout; when polling; then it reports "not done" at exactly the
  // deadline, after a final read made at that moment.
  const clock = virtualClock();
  const result = pollUntil({ read: () => 'never', isDone: () => false, timeoutMs: 2500, intervalMs: 1000, now: clock.now, sleep: clock.sleep });
  assert.equal(result.done, false);
  assert.equal(result.elapsedMs, 2500);
  assert.equal(result.attempts, 4);
});

test('pollUntil catches a condition that becomes true exactly at the deadline', () => {
  // Given a condition that becomes true on the read made at the deadline; when polling; then it is reported done.
  const clock = virtualClock();
  let reads = 0;
  const result = pollUntil({ read: () => ++reads, isDone: (v) => v === 3, timeoutMs: 2000, intervalMs: 1000, now: clock.now, sleep: clock.sleep });
  assert.equal(result.done, true);
});

test('pollUntil with a first read that already holds does not sleep', () => {
  // Given a condition that holds on the first read; when polling; then there is one attempt and no sleep.
  const clock = virtualClock();
  let sleeps = 0;
  const result = pollUntil({ read: () => 1, isDone: () => true, timeoutMs: 5000, intervalMs: 1000, now: clock.now, sleep: (ms) => { sleeps += 1; clock.sleep(ms); } });
  assert.equal(result.attempts, 1);
  assert.equal(sleeps, 0);
});

test('pollUntil does not swallow a read failure', () => {
  // Given a read that throws; when polling; then the error propagates to the caller.
  const clock = virtualClock();
  assert.throws(() => pollUntil({ read: () => { throw new Error('503'); }, isDone: () => true, timeoutMs: 1000, intervalMs: 100, now: clock.now, sleep: clock.sleep }), /503/);
});

test('observe reads for the whole duration and collects every unhealthy reading', () => {
  // Given a read that counts up and a check that rejects the value 3; when observing for 5 s at a 1 s interval;
  // then six samples are taken and the single unhealthy one (value 3 at 2 s) is recorded.
  const clock = virtualClock();
  let reads = 0;
  const result = observe({ read: () => ++reads, isHealthy: (v) => v !== 3, durationMs: 5000, intervalMs: 1000, now: clock.now, sleep: clock.sleep });
  assert.equal(result.elapsedMs, 5000);
  assert.equal(result.samples, 6);
  assert.deepEqual(result.violations, [{ atMs: 2000, value: 3 }]);
});

test('observe with only healthy readings has no violations', () => {
  // Given readings that are always healthy; when observing for 3 s at a 2 s interval; then there are no violations
  // and three samples (at 0, 2 and 3 s).
  const clock = virtualClock();
  const result = observe({ read: () => 'ok', isHealthy: () => true, durationMs: 3000, intervalMs: 2000, now: clock.now, sleep: clock.sleep });
  assert.deepEqual(result.violations, []);
  assert.equal(result.samples, 3);
});

test('observe stops exactly at the duration when the interval does not divide it', () => {
  // Given a 2.5 s duration and a 2 s interval; when observing; then the last wait is shortened so the run ends
  // at exactly 2.5 s.
  const clock = virtualClock();
  const result = observe({ read: () => 1, isHealthy: () => true, durationMs: 2500, intervalMs: 2000, now: clock.now, sleep: clock.sleep });
  assert.equal(result.elapsedMs, 2500);
});

test('parseTiming defaults match the compose overlay (interval 5 s, TTL 15 s)', () => {
  // Given no timing variables; when the timing is parsed; then it uses the overlay's 5 s interval and 15 s TTL and
  // a 30 s TTL for the synthetic registration.
  const timing = parseTiming({});
  assert.equal(timing.intervalSec, 5);
  assert.equal(timing.ttlSec, 15);
  assert.equal(timing.probeTtlSec, 30);
});

test('parseTiming reads overrides from env', () => {
  // Given interval, TTL and margin set in the environment; when the timing is parsed; then those values are used.
  const timing = parseTiming({ REGISTRY_INTERVAL_SEC: '10', REGISTRY_TTL_SEC: '40', REGISTRY_MARGIN_SEC: '3' });
  assert.deepEqual([timing.intervalSec, timing.ttlSec, timing.marginSec], [10, 40, 3]);
});

test('parseTiming rejects a TTL that is not greater than the interval and non-positive numbers', () => {
  // Given a TTL equal to the interval, a TTL of zero and a non-numeric margin; when parsed; then each is rejected
  // with a message that names the variable.
  assert.throws(() => parseTiming({ REGISTRY_INTERVAL_SEC: '15', REGISTRY_TTL_SEC: '15' }), /greater than REGISTRY_INTERVAL_SEC/);
  assert.throws(() => parseTiming({ REGISTRY_TTL_SEC: '0' }), /REGISTRY_TTL_SEC must be a positive number/);
  assert.throws(() => parseTiming({ REGISTRY_MARGIN_SEC: 'soon' }), /REGISTRY_MARGIN_SEC/);
});

test('deadlines: hide = TTL + margin, return = start-up + interval + margin, renewal = more than three TTLs', () => {
  // Given the default timing; when the deadlines are computed; then hiding allows 25 s, the return 105 s, the renewal
  // window 50 s (longer than three TTLs), and a 30 s probe TTL expires within 40 s.
  const timing = parseTiming({});
  assert.equal(hideDeadlineMs(timing), 25000);
  assert.equal(returnDeadlineMs(timing), 105000);
  assert.equal(renewalWindowMs(timing), 50000);
  assert.ok(renewalWindowMs(timing) > 3 * timing.ttlSec * 1000);
  assert.equal(expiryDeadlineMs(30, timing), 40000);
});

test('formatSummary lists every check, marks failures with their counts and gives a verdict', () => {
  // Given a summary with one passing and one failing check; when the text is built; then both are listed, the
  // failure shows its counts, and the verdict says one of two failed.
  const data = { root_group: { checks: [{ name: 'good', passes: 1, fails: 0 }, { name: 'bad', passes: 0, fails: 2 }] } };
  const text = formatSummary(data);
  assert.match(text, /✓ good\n/);
  assert.match(text, /✗ bad \(0 passed, 2 failed\)/);
  assert.match(text, /FAIL: 1 of 2 checks failed/);
});

test('formatSummary passes when no check failed and copes with a summary without checks', () => {
  // Given a summary with only passing checks and an empty summary; when the text is built; then the verdict is PASS.
  assert.match(formatSummary({ root_group: { checks: [{ name: 'good', passes: 3, fails: 0 }] } }), /PASS: 1 checks/);
  assert.match(formatSummary({}), /PASS: 0 checks/);
});

test('the legacy schema is the current one without the TTL field, which is an optional int', () => {
  // Given both schema versions; when they are compared; then the legacy one lacks only the last field, and the
  // current one declares it as a nullable int with a null default.
  const legacy = probeSchema('legacy');
  const current = probeSchema('ttl');
  assert.equal(legacy.namespace, 'org.projectcontinuum.core.protocol.event');
  assert.equal(legacy.name, 'FeatureRegistrationRequest');
  assert.equal(legacy.fields.some((f) => f.name === 'ttlSeconds'), false);
  assert.deepEqual(current.fields.slice(0, -1), legacy.fields);
  assert.deepEqual(current.fields.at(-1), { name: 'ttlSeconds', type: ['null', 'int'], default: null });
});

test('probeMessage of the legacy kind has no TTL field and the current kind wraps the TTL as an Avro union', () => {
  // Given a legacy and a current message built for the same node; when their fields are read; then only the current
  // one carries the TTL, written as {"int": 30}, plus the probe's category, node id and task queue.
  const legacy = probeMessage('legacy', { nowMs: 5 });
  assert.equal('ttlSeconds' in legacy, false);
  const current = probeMessage('ttl', { nowMs: 5, ttlSeconds: 30 });
  assert.deepEqual(current.ttlSeconds, { int: 30 });
  assert.equal(current.registeredAtTimestampUtc, 5);
  assert.deepEqual(current.categories, [PROBE_CATEGORY]);
  assert.equal(current.nodeId, PROBE_NODE_ID);
  assert.equal(current.taskQueue, PROBE_TASK_QUEUE);
});

test('probeMessage carries only the fields its schema declares', () => {
  // Given each kind's message and schema; when their field names are compared; then they are identical (the Avro
  // console producer rejects a message with unknown or missing fields).
  for (const kind of ['legacy', 'ttl']) {
    const declared = probeSchema(kind).fields.map((f) => f.name).sort();
    const sent = Object.keys(probeMessage(kind, { nowMs: 1, ttlSeconds: 20 })).sort();
    assert.deepEqual(sent, declared, kind);
  }
});

test('probeMessage rejects an unknown kind and a missing or non-integer TTL', () => {
  // Given an unknown kind, and TTL values that are missing, fractional or zero; when messages are built;
  // then each is rejected with a clear message.
  assert.throws(() => probeMessage('other', { nowMs: 1 }), /kind must be one of/);
  assert.throws(() => probeMessage('ttl', { nowMs: 1 }), /positive integer/);
  assert.throws(() => probeMessage('ttl', { nowMs: 1, ttlSeconds: 1.5 }), /positive integer/);
  assert.throws(() => probeMessage('ttl', { nowMs: 1, ttlSeconds: 0 }), /positive integer/);
  assert.throws(() => probeSchema('nope'), /kind must be one of/);
});

test('the manifest in the message is a node definition the bridge can read (title, description, nodeModel)', () => {
  // Given a message built for the probe node; when its manifest text is parsed; then it equals the probe manifest
  // and has the title, description and node model the bridge needs to store the node.
  const manifest = JSON.parse(probeMessage('legacy', { nowMs: 1 }).nodeManifest);
  assert.deepEqual(manifest, probeManifest());
  assert.equal(manifest.nodeModel, PROBE_NODE_ID);
  assert.ok(manifest.title && manifest.description);
});
