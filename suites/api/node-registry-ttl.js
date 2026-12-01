// api-server + message-bridge: the node registry hides nodes whose worker stopped announcing them and lists them
// again when it returns. One phase per run, chosen by PHASE, because the worker is stopped and started from outside
// (scripts/registry-ttl.sh does that and runs the phases in order; `make registry-ttl`).
//
//   renewal     normal running for more than three TTLs: every feature-base node and the Loop stay listed. Writes the
//               baseline (what the palette, task queues and documentation looked like) to REGISTRY_STATE_FILE.
//   hidden      run after the feature-base worker was stopped: its nodes and the categories that held only them leave
//               `children` and `search` within TTL + margin, the Loop stays, and nothing else changes: task-queue
//               lookup, documentation and a workflow start still work for the hidden nodes.
//   returned    run after the worker was started again: the nodes are listed again, and every answer equals the baseline.
//   legacy      run after a registration WITHOUT a TTL (an older worker SDK) was published for a synthetic node: it is
//               stored (task queue and documentation resolve) but never listed.
//   legacy-ttl  run after the same node was published WITH a TTL: it is listed, then hidden again once the TTL passes.
//
// Needs a stack whose workers, orchestration service and bridge run the TTL-aware build with the short timing of
// docker/docker-compose.registry-ttl.yml. Not part of `make api`: it empties the palette for a while.
import { check, fail, sleep } from 'k6';
import { cfg } from '../../lib/config.js';
import { tenant, tenantIds } from '../../lib/tenant.js';
import { FIXTURE_NODES } from '../../lib/capabilities.js';
import { LOOP_CATEGORY, LOOP_NODE_MODEL } from '../../lib/loopmodel.js';
import {
  categoriesHeldOnlyBy,
  differingIds,
  expiryDeadlineMs,
  featureBaseNodeIds,
  formatSummary,
  hideDeadlineMs,
  isFeatureBase,
  missingFrom,
  parseTiming,
  renewalWindowMs,
  returnDeadlineMs,
} from '../../lib/registry.js';
import { PROBE_CATEGORY, PROBE_NODE_ID, PROBE_TASK_QUEUE, PROBE_TITLE } from '../../lib/registryprobe.js';
import {
  documentationDigests,
  documentationOf,
  observePalette,
  pollPalette,
  readPalette,
  searchPalette,
  startThenTerminate,
  taskQueues,
} from '../../lib/registryapi.js';
import { newRunId } from '../../lib/util.js';

const PHASE = __ENV.PHASE || '';
const STATE_FILE = __ENV.REGISTRY_STATE_FILE || '';
const NEEDS_BASELINE = ['hidden', 'returned'];

// The baseline written by the renewal phase, read once when the script loads (open() only works there).
const SAVED_BASELINE = NEEDS_BASELINE.includes(PHASE) && STATE_FILE ? JSON.parse(open(STATE_FILE)) : undefined;

export const options = {
  scenarios: {
    registry: { executor: 'shared-iterations', vus: 1, iterations: 1, maxDuration: '15m' },
  },
  setupTimeout: '240s',
  thresholds: { checks: ['rate==1'] },
};

/** Short class name of a node id, used as a search term (the search also matches the node id). */
const simpleName = (nodeId) => nodeId.substring(nodeId.lastIndexOf('.') + 1);

// --- baseline -------------------------------------------------------------------------------------------------

/**
 * Records what the palette, task-queue lookup and documentation look like while everything is healthy, so later
 * phases can prove nothing was lost or changed. Runs in setup() of the renewal phase.
 */
function captureBaseline(t, timing) {
  // Wait until the recreated services have announced the feature-base fixture nodes and the Loop.
  const found = pollPalette({
    read: () => readPalette(t),
    isDone: (s) => FIXTURE_NODES.every((id) => id in s.nodes) && LOOP_NODE_MODEL in s.nodes,
    timeoutMs: timing.baselineTimeoutSec * 1000,
    intervalMs: 2000,
  });
  if (!found.done) {
    fail(`after ${timing.baselineTimeoutSec}s the palette still lacks the feature-base nodes or the Loop: is the stack up on TTL-aware images?`);
  }
  // The worker sends its nodes one after the other; one more interval makes sure the baseline holds all of them.
  sleep(timing.intervalSec + 1);
  // Read the settled palette and pick out the feature-base nodes and where each is listed.
  const palette = readPalette(t);
  const ids = featureBaseNodeIds(palette);
  const queues = taskQueues(t, ids);
  const featureBaseNodes = {};
  ids.forEach((id) => {
    featureBaseNodes[id] = palette.nodes[id];
  });
  // Everything a later phase compares against: placement, categories that exist only for these nodes, the Loop's
  // category, the task queues and a digest of every node's documentation.
  return {
    featureBaseNodes,
    featureBaseOnlyCategories: categoriesHeldOnlyBy(palette, isFeatureBase),
    loopCategory: palette.nodes[LOOP_NODE_MODEL],
    taskQueues: queues,
    documentation: documentationDigests(t, ids),
  };
}

/** k6 setup(): validates the phase, prepares the tenant and timing, and (renewal only) captures the baseline. */
export function setup() {
  // Validate the inputs first so a mistake fails fast with a clear message.
  if (!PHASES[PHASE]) {
    fail(`PHASE must be one of ${Object.keys(PHASES).join(', ')}; got '${PHASE}'. scripts/registry-ttl.sh runs them in order.`);
  }
  if (NEEDS_BASELINE.includes(PHASE) && !SAVED_BASELINE) {
    fail(`PHASE=${PHASE} compares with the baseline of the renewal phase: set REGISTRY_STATE_FILE to the file that phase wrote.`);
  }
  // Timing and the tenant every request of this run is made as.
  const timing = parseTiming(__ENV);
  const runId = cfg.runId || newRunId();
  const [tenantId] = tenantIds(runId, ['registry']);
  // Only the renewal phase captures a baseline; the others read the one it saved.
  if (PHASE !== 'renewal') {
    return { runId, tenantId, timing };
  }
  // The services were just recreated by the script, so wait for the nodes instead of failing on the first read.
  return { runId, tenantId, timing, baseline: captureBaseline(tenant(tenantId), timing) };
}

// --- renewal ----------------------------------------------------------------------------------------------------

/** Normal running: nothing may drop out of the palette for more than three TTLs. */
function renewalPhase(ctx) {
  const { t, timing, baseline } = ctx;
  // Every node that must stay listed: the feature-base nodes and the Loop.
  const expected = [...Object.keys(baseline.featureBaseNodes), LOOP_NODE_MODEL];
  // Watch the palette for longer than three TTLs; every reading must still contain all of them.
  const watched = observePalette({
    read: () => readPalette(t),
    isHealthy: (palette) => missingFrom(expected, Object.keys(palette.nodes)).length === 0,
    durationMs: renewalWindowMs(timing),
    intervalMs: 2000,
  });
  // Explain a failure in the log: which readings were missing nodes, and which nodes.
  if (watched.violations.length > 0) {
    console.warn(`nodes missing from the palette ${watched.violations.length} of ${watched.samples} times; first at ${watched.violations[0].atMs} ms: ${missingFrom(expected, Object.keys(watched.violations[0].value.nodes)).join(', ')}`);
  }
  check(watched, {
    'the palette was watched for more than three TTLs': (w) => w.elapsedMs > 3 * timing.ttlSec * 1000,
    'every feature-base node and the Loop stayed listed in every reading': (w) => w.violations.length === 0,
  });
  // After the watch: the categories are still there, and search agrees with the tree.
  const palette = readPalette(t);
  check(palette, {
    'the categories of the feature-base nodes are still listed': (p) => missingFrom(baseline.featureBaseOnlyCategories, p.categories).length === 0,
    [`the palette still has the '${LOOP_CATEGORY}' category`]: (p) => p.categories.includes(LOOP_CATEGORY),
  });
  searchChecks(ctx, { listed: true, label: 'while running' });
}

// --- search, shared by the phases that look at both lists --------------------------------------------------------

/** Checks `search` for the three fixture nodes (expected listed or not, per `listed`) and for the Loop. */
function searchChecks(ctx, { listed, label }) {
  const { t } = ctx;
  // The feature-base fixture nodes: found while their worker is announcing them, not found once it is gone.
  for (const nodeId of FIXTURE_NODES) {
    const found = searchPalette(t, simpleName(nodeId)).nodeIds.includes(nodeId);
    check(found, { [`${label}: search ${listed ? 'finds' : 'does not find'} ${simpleName(nodeId)}`]: (f) => f === listed });
  }
  // The Loop is announced by the orchestration service, which keeps running: always found, under its category.
  const loop = searchPalette(t, 'Loop');
  check(loop, {
    [`${label}: search finds the Loop`]: (r) => r.nodeIds.includes(LOOP_NODE_MODEL),
    [`${label}: search lists the Loop under '${LOOP_CATEGORY}'`]: (r) => r.categoryIds.includes(LOOP_CATEGORY),
  });
}

/** Task-queue lookup and documentation of every feature-base node of the baseline answer exactly as they did before. */
function answersUnchangedChecks(ctx, label) {
  const { t, baseline } = ctx;
  // Ask again for the same ids the baseline covered.
  const ids = Object.keys(baseline.featureBaseNodes);
  const queues = taskQueues(t, ids);
  const digests = documentationDigests(t, ids);
  // Exact-id lookups ignore expiry, so they must answer as before whether or not the nodes are listed.
  check(queues, {
    [`${label}: task-queue lookup maps every feature-base node as before`]: (q) => differingIds(baseline.taskQueues, q).length === 0,
  });
  check(digests, {
    [`${label}: every feature-base node has the same documentation as before`]: (d) => differingIds(baseline.documentation, d).length === 0,
    [`${label}: documentation of a feature-base node is 200`]: (d) => Object.values(d).every((digest) => digest !== ''),
  });
}

// --- hidden -------------------------------------------------------------------------------------------------------

/** The feature-base worker was stopped: its nodes expire out of the listings, everything else carries on. */
function hiddenPhase(ctx) {
  const { t, timing, baseline, runId } = ctx;
  // Wait for the nodes to expire (TTL + margin after the stop).
  const gone = pollPalette({
    read: () => readPalette(t),
    isDone: (palette) => featureBaseNodeIds(palette).length === 0,
    timeoutMs: hideDeadlineMs(timing),
    intervalMs: timing.pollMs,
  });
  console.log(`the feature-base nodes left the palette after ${gone.elapsedMs} ms (limit ${hideDeadlineMs(timing)} ms)`);
  // They must stay hidden: watch for two more intervals to catch a flicker.
  const stays = observePalette({
    read: () => readPalette(t),
    isHealthy: (palette) => featureBaseNodeIds(palette).length === 0,
    durationMs: 2 * timing.intervalSec * 1000,
    intervalMs: timing.pollMs,
  });
  check(gone, { 'the feature-base nodes leave the palette within the TTL plus the margin': (g) => g.done });
  check(stays, { 'they stay hidden for two more intervals': (s) => s.violations.length === 0 });
  // The tree: categories that held only feature-base nodes are gone; the Loop and its category remain.
  const palette = gone.value;
  check(palette, {
    'categories that held only feature-base nodes are no longer listed': (p) => baseline.featureBaseOnlyCategories.every((c) => !p.categories.includes(c)),
    'the Loop is still listed by children': (p) => p.nodes[LOOP_NODE_MODEL] === baseline.loopCategory,
    [`the palette still has the '${LOOP_CATEGORY}' category`]: (p) => p.categories.includes(LOOP_CATEGORY),
  });
  // Search agrees with the tree, and the by-id answers are unchanged (nothing was deleted).
  searchChecks(ctx, { listed: false, label: 'while hidden' });
  answersUnchangedChecks(ctx, 'while hidden');
  // A workflow that uses the hidden nodes must still be accepted: start validates by exact id, not by listing.
  check(startThenTerminate(t, runId), { 'a workflow using the hidden nodes is accepted by start': (status) => status === 200 });
}

// --- returned -----------------------------------------------------------------------------------------------------

/** The worker was started again: its nodes are announced again and everything matches the baseline. */
function returnedPhase(ctx) {
  const { t, timing, baseline } = ctx;
  const expected = Object.keys(baseline.featureBaseNodes);
  // Wait for the worker to start and announce (start-up time + one interval + margin).
  const back = pollPalette({
    read: () => readPalette(t),
    isDone: (palette) => missingFrom(expected, Object.keys(palette.nodes)).length === 0 && missingFrom(baseline.featureBaseOnlyCategories, palette.categories).length === 0,
    timeoutMs: returnDeadlineMs(timing),
    intervalMs: timing.pollMs,
  });
  console.log(`the feature-base nodes were listed again after ${back.elapsedMs} ms (limit ${returnDeadlineMs(timing)} ms, includes the worker's start-up)`);
  check(back, { 'the feature-base nodes and their categories are listed again': (b) => b.done });
  // Same placement as before, the Loop untouched, search and by-id answers as in the baseline.
  check(back.value, {
    'every node is under the same category as before': (p) => expected.every((id) => p.nodes[id] === baseline.featureBaseNodes[id]),
    'the Loop is still listed': (p) => p.nodes[LOOP_NODE_MODEL] === baseline.loopCategory,
  });
  searchChecks(ctx, { listed: true, label: 'after the return' });
  answersUnchangedChecks(ctx, 'after the return');
}

// --- legacy (a registration without a TTL) --------------------------------------------------------------------------

/** What the palette and the search currently show of the synthetic probe node. */
function probeListed(t) {
  const palette = readPalette(t);
  const search = searchPalette(t, PROBE_TITLE);
  return { palette, search };
}

/** True when neither the tree, the search nor the category list shows the probe node. */
function probeHidden(view) {
  return !(PROBE_NODE_ID in view.palette.nodes) && !view.search.nodeIds.includes(PROBE_NODE_ID) && !view.palette.categories.includes(PROBE_CATEGORY);
}

/** A registration without a TTL (older SDK) was published: the node is stored and resolvable, but never listed. */
function legacyPhase(ctx) {
  const { t, timing } = ctx;
  // Wait until the bridge has stored the node: its task queue then resolves by id.
  const stored = pollPalette({
    read: () => taskQueues(t, [PROBE_NODE_ID]),
    isDone: (queues) => queues[PROBE_NODE_ID] === PROBE_TASK_QUEUE,
    timeoutMs: 2 * timing.marginSec * 1000,
    intervalMs: timing.pollMs,
  });
  check(stored, { 'a registration without a TTL is stored: its task queue resolves': (s) => s.done });
  // It must stay out of the listings for a whole interval (the same rule that hides a node whose worker is gone).
  const hidden = observePalette({
    read: () => probeListed(t),
    isHealthy: probeHidden,
    durationMs: timing.intervalSec * 1000,
    intervalMs: timing.pollMs,
  });
  check(hidden, { 'it is not listed by children or search': (h) => h.violations.length === 0 });
  // Its documentation is still served, as for any registered node.
  const doc = documentationOf(t, PROBE_NODE_ID);
  check(doc, { 'its documentation is 200': (d) => d.status === 200 });
}

/** The same node was then published WITH a TTL: it is listed, and hidden again once the TTL has passed. */
function legacyTtlPhase(ctx) {
  const { t, timing } = ctx;
  // Wait until the node shows up in the tree.
  const listed = pollPalette({
    read: () => probeListed(t),
    isDone: (view) => PROBE_NODE_ID in view.palette.nodes,
    timeoutMs: 2 * timing.marginSec * 1000,
    intervalMs: timing.pollMs,
  });
  check(listed, { 'the same node published with a TTL is listed': (l) => l.done });
  // Search and the category list agree, and the by-id answer did not change.
  check(listed.value, {
    'search finds it too': (v) => v.search.nodeIds.includes(PROBE_NODE_ID),
    'its category is listed': (v) => v.palette.categories.includes(PROBE_CATEGORY),
  });
  check(taskQueues(t, [PROBE_NODE_ID]), { 'its task queue is unchanged': (q) => q[PROBE_NODE_ID] === PROBE_TASK_QUEUE });
  // Nothing announces it again, so it must expire within its TTL plus the margin.
  const expired = pollPalette({
    read: () => probeListed(t),
    isDone: probeHidden,
    timeoutMs: expiryDeadlineMs(timing.probeTtlSec, timing),
    intervalMs: timing.pollMs,
  });
  console.log(`the probe node was hidden again after ${expired.elapsedMs} ms (TTL ${timing.probeTtlSec} s)`);
  check(expired, { 'with no further announcement it is hidden again once its TTL has passed': (e) => e.done });
}

/** The phase functions, by the value of PHASE. Each receives `{t, runId, timing, baseline}`. */
const PHASES = {
  renewal: renewalPhase,
  hidden: hiddenPhase,
  returned: returnedPhase,
  legacy: legacyPhase,
  'legacy-ttl': legacyTtlPhase,
};

/** k6 default function: runs the one phase chosen by PHASE as the suite's tenant. */
export default function (data) {
  // The renewal phase gets its baseline from setup(); later phases read the file the renewal phase wrote.
  const baseline = data.baseline || SAVED_BASELINE;
  PHASES[PHASE]({ t: tenant(data.tenantId), runId: data.runId, timing: data.timing, baseline });
}

/**
 * k6 end-of-run hook: prints the checks and, after the renewal phase, writes the baseline to REGISTRY_STATE_FILE
 * for the later phases (k6 cannot write files from the test itself, only from here).
 */
export function handleSummary(data) {
  const output = { stdout: formatSummary(data) };
  const baseline = data.setup_data && data.setup_data.baseline;
  if (PHASE === 'renewal' && STATE_FILE && baseline) {
    output[STATE_FILE] = JSON.stringify(baseline, null, 2);
  }
  return output;
}
