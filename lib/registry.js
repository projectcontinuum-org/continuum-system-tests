// Pure helpers for the node-registry expiry suite (suites/api/node-registry-ttl.js): reading the palette as a
// snapshot, polling with a deadline, the timing rules and the end-of-run text. No k6 imports, so everything here is
// unit-tested with plain node (test/registry.test.js). The k6 calls live in lib/registryapi.js.
import { flattenTree } from './util.js';

/** Package of the nodes served by the feature-base worker; they are the ones the suite stops and starts. */
export const FEATURE_BASE_PREFIX = 'org.projectcontinuum.feature.base.';

/** True for a node id of the feature-base worker (the nodes the suite stops and starts). */
export function isFeatureBase(nodeId) {
  return String(nodeId).startsWith(FEATURE_BASE_PREFIX);
}

/**
 * Walks the palette. `readChildren(parentId)` returns the items below a category ('' is the root) and must throw when
 * the api-server does not answer, because an unreachable server would otherwise look like an empty palette.
 * Returns `{ nodes: {nodeId: idOfTheListingCategory}, categories: [categoryId, ...] }`; the root is ''.
 */
export function snapshotTree(readChildren, { maxDepth = 12 } = {}) {
  // nodes: node id -> id of the category that lists it; categories: every category id met on the way down.
  const nodes = {};
  const categories = [];
  // Category ids already visited, so a palette that lists a category under itself cannot loop for ever.
  const seen = new Set();
  const walk = (parentId, depth) => {
    for (const item of readChildren(parentId) || []) {
      if (item.type === 'NODE') {
        // A node: remember which category listed it.
        nodes[item.id] = parentId;
      } else if (item.type === 'CATEGORY' && !seen.has(item.id) && depth < maxDepth) {
        // A category: record it once, then open it to read what it lists.
        seen.add(item.id);
        categories.push(item.id);
        walk(item.id, depth + 1);
      }
    }
  };
  // Start at the root ('' is the root's parent id).
  walk('', 0);
  return { nodes, categories };
}

/** Nodes and categories found in a search answer (matches come nested under the categories of their path). */
export function searchSnapshot(items) {
  // Matches are nested under the categories of their path: flatten, then split by type.
  const flat = flattenTree(items);
  return {
    nodeIds: flat.filter((i) => i.type === 'NODE').map((i) => i.id),
    categoryIds: flat.filter((i) => i.type === 'CATEGORY').map((i) => i.id),
  };
}

/** The ids of the feature-base nodes in a palette snapshot (the nodes the suite stops and starts). */
export function featureBaseNodeIds(snapshot) {
  return Object.keys(snapshot.nodes).filter(isFeatureBase);
}

/** Entries of `expected` that `actual` does not contain. */
export function missingFrom(expected, actual) {
  // A set makes each membership test cheap and ignores duplicates in `actual`.
  const present = new Set(actual);
  return [...expected].filter((e) => !present.has(e));
}

/**
 * Categories whose whole subtree is made of nodes for which `belongsTo(nodeId)` is true (and that hold at least one).
 * Such a category must disappear when exactly those nodes expire. A node is below category X when the category listing
 * it is X or a path below X.
 */
export function categoriesHeldOnlyBy(snapshot, belongsTo) {
  return snapshot.categories.filter((categoryId) => {
    // Every node anywhere below this category; the "/" keeps "Analytics Extra" from counting as below "Analytics".
    const below = Object.keys(snapshot.nodes).filter((nodeId) => {
      const parent = snapshot.nodes[nodeId];
      return parent === categoryId || parent.startsWith(`${categoryId}/`);
    });
    // An empty category is not "held" by anything; otherwise all nodes below it must belong to the predicate.
    return below.length > 0 && below.every(belongsTo);
  });
}

/** Ids whose value differs between two `{id: value}` maps (an id missing on either side counts as different). */
export function differingIds(expected, actual) {
  // Look at the ids of both maps, so an id that was added or removed is found too.
  const ids = new Set([...Object.keys(expected), ...Object.keys(actual)]);
  return [...ids].filter((id) => expected[id] !== actual[id]);
}

/**
 * Reads until `isDone(value)` or the deadline. Always makes a last read at the deadline, so a condition that became
 * true just before it is not missed. Returns `{done, value, elapsedMs, attempts}`.
 */
export function pollUntil({ read, isDone, timeoutMs, intervalMs, now = Date.now, sleep }) {
  const startedAt = now();
  let attempts = 0;
  for (;;) {
    // Read and measure how long the poll has been running.
    const value = read();
    attempts += 1;
    const elapsedMs = now() - startedAt;
    // Condition met: stop at once.
    if (isDone(value)) {
      return { done: true, value, elapsedMs, attempts };
    }
    // Deadline reached (this read was the last one): give up.
    if (elapsedMs >= timeoutMs) {
      return { done: false, value, elapsedMs, attempts };
    }
    // Otherwise wait, but never past the deadline, so the last read happens exactly at it.
    sleep(Math.min(intervalMs, timeoutMs - elapsedMs));
  }
}

/**
 * Reads for a fixed time and collects every reading for which `isHealthy(value)` was false. Used to prove that
 * something stays true the whole time (listed during renewal, hidden after expiry). Returns
 * `{violations: [{atMs, value}], samples, elapsedMs}`.
 */
export function observe({ read, isHealthy, durationMs, intervalMs, now = Date.now, sleep }) {
  const startedAt = now();
  const violations = [];
  let samples = 0;
  for (;;) {
    // Take one reading and note when (relative to the start) it was taken.
    const value = read();
    const atMs = now() - startedAt;
    samples += 1;
    // Keep every reading that breaks the expectation, with its time, so the failure can be explained.
    if (!isHealthy(value)) {
      violations.push({ atMs, value });
    }
    // Stop once the full duration has been observed (the last reading is taken at the end).
    if (atMs >= durationMs) {
      return { violations, samples, elapsedMs: atMs };
    }
    // Wait for the next reading, but never past the end of the observation.
    sleep(Math.min(intervalMs, durationMs - atMs));
  }
}

/** Reads a positive number from the environment (`fallback` when unset or empty); anything else is an error. */
const numberFrom = (env, name, fallback) => {
  const raw = env[name];
  if (raw === undefined || raw === '') {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} must be a positive number, got: ${raw}`);
  }
  return value;
};

/**
 * Timing of one run, from env vars. The defaults match docker/docker-compose.registry-ttl.yml (interval 5 s, TTL 15 s);
 * `probeTtlSec` is the TTL of the synthetic registration published by the script and must be at least the bridge's
 * minimum (the overlay lowers it to 5).
 */
export function parseTiming(env) {
  // Read every value, falling back to the defaults that match docker-compose.registry-ttl.yml.
  const timing = {
    intervalSec: numberFrom(env, 'REGISTRY_INTERVAL_SEC', 5),
    ttlSec: numberFrom(env, 'REGISTRY_TTL_SEC', 15),
    marginSec: numberFrom(env, 'REGISTRY_MARGIN_SEC', 10),
    startupSec: numberFrom(env, 'REGISTRY_WORKER_START_SEC', 90),
    baselineTimeoutSec: numberFrom(env, 'REGISTRY_BASELINE_TIMEOUT_SEC', 150),
    probeTtlSec: numberFrom(env, 'REGISTRY_PROBE_TTL_SEC', 30),
    pollMs: numberFrom(env, 'REGISTRY_POLL_MS', 1000),
  };
  // A TTL that does not outlast one interval would make nodes expire between two announcements: refuse it.
  if (timing.ttlSec <= timing.intervalSec) {
    throw new Error(`REGISTRY_TTL_SEC (${timing.ttlSec}) must be greater than REGISTRY_INTERVAL_SEC (${timing.intervalSec})`);
  }
  return timing;
}

/** A stopped worker's nodes leave the palette one TTL after its last announcement; the margin covers polling and the bridge. */
export function hideDeadlineMs(timing) {
  return (timing.ttlSec + timing.marginSec) * 1000;
}

/** A started worker announces at once when it is ready, so its nodes are back within its start-up plus one interval. */
export function returnDeadlineMs(timing) {
  return (timing.startupSec + timing.intervalSec + timing.marginSec) * 1000;
}

/** Normal running is watched for more than three TTLs, so every node has been renewed several times. */
export function renewalWindowMs(timing) {
  return (3 * timing.ttlSec + timing.intervalSec) * 1000;
}

/** How long a registration with `ttlSec` stays listed at most, counted from its announcement. */
export function expiryDeadlineMs(ttlSec, timing) {
  return (ttlSec + timing.marginSec) * 1000;
}

/**
 * Text for the end of a k6 run: one line per check and a verdict. The suite replaces k6's own summary (it must also
 * write the baseline file), so the checks stay visible.
 */
export function formatSummary(data) {
  // k6 hands over the checks of the root group; tolerate a summary that has none.
  const checks = (data && data.root_group && data.root_group.checks) || [];
  // One line per check: a tick or a cross, and the pass/fail counts only for a check that failed.
  const lines = checks.map((c) => `  ${c.fails > 0 ? '✗' : '✓'} ${c.name}${c.fails > 0 ? ` (${c.passes} passed, ${c.fails} failed)` : ''}`);
  // The verdict counts checks, not individual calls.
  const failed = checks.filter((c) => c.fails > 0).length;
  const verdict = failed === 0 ? `PASS: ${checks.length} checks` : `FAIL: ${failed} of ${checks.length} checks failed`;
  return `\n${lines.join('\n')}\n\n${verdict}\n`;
}
