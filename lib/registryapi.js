import crypto from 'k6/crypto';
import { sleep } from 'k6';
import { cfg } from './config.js';
import { observe, pollUntil, searchSnapshot, snapshotTree } from './registry.js';
import { safeJson } from './util.js';
import { workflowModel } from './workflows.js';

// k6 side of the node-registry expiry suite: reads of the node explorer, documentation and task-queue lookup, and a
// workflow start. The decisions (what to compare, how long to wait) are the pure helpers in lib/registry.js.

const NE = '/api/v1/node-explorer';
const WF = '/api/v1/workflow';

/** Reads that must not hide an outage: an unreachable api-server would otherwise look like an empty palette. */
function expectOk(res, what) {
  if (res.status !== 200) {
    throw new Error(`${what} answered HTTP ${res.status}, expected 200`);
  }
  return res;
}

/** The whole palette as `{nodes, categories}`, walked through `children` from the root. */
export function readPalette(t) {
  // The walker asks for the children of one category at a time; each answer must be a 200 (see expectOk).
  return snapshotTree((parentId) => {
    const res = t.get(cfg.apiServer, `${NE}/children?parentId=${encodeURIComponent(parentId)}`, { endpoint: 'registry_children' });
    return safeJson(expectOk(res, `children of '${parentId}'`).body) || [];
  });
}

/** `{nodeIds, categoryIds}` found by a search query. */
export function searchPalette(t, query) {
  const res = t.get(cfg.apiServer, `${NE}/search?query=${encodeURIComponent(query)}`, { endpoint: 'registry_search' });
  return searchSnapshot(safeJson(expectOk(res, `search '${query}'`).body) || []);
}

/** `{nodeId: taskQueue}` for the ids the registry knows (listed or not); unknown ids are left out. */
export function taskQueues(t, nodeIds) {
  const res = t.post(cfg.apiServer, `${NE}/nodes/task-queues`, nodeIds, { endpoint: 'registry_task_queues' });
  return safeJson(expectOk(res, 'task-queues').body) || {};
}

/** HTTP status and a digest of the documentation of one node, so two reads can be compared without keeping the text. */
export function documentationOf(t, nodeId) {
  const res = t.get(cfg.apiServer, `${NE}/nodes/${encodeURIComponent(nodeId)}/documentation`, { endpoint: 'registry_doc' });
  // Only a 200 has a body worth hashing; any other status leaves the digest empty so callers can tell it apart.
  return { status: res.status, digest: res.status === 200 ? crypto.sha256(res.body, 'hex') : '' };
}

/** `{nodeId: digest}` of the documentation of every id; a node whose documentation does not answer 200 has an empty digest. */
export function documentationDigests(t, nodeIds) {
  const digests = {};
  // One request per node; the digest (not the text) is kept so two reads can be compared cheaply.
  for (const id of nodeIds) {
    digests[id] = documentationOf(t, id).digest;
  }
  return digests;
}

/** Starts the fixture workflow as `t` and terminates it again in a `finally`. Returns the start's HTTP status. */
export function startThenTerminate(t, runId) {
  // Start the fixture workflow (it uses feature-base nodes, which may be hidden from the palette at this moment).
  const res = t.post(cfg.apiServer, WF, workflowModel(runId, t.id, 1), { endpoint: 'registry_workflow_start' });
  const workflowId = res.status === 200 ? (safeJson(res.body) || {}).workflowId : undefined;
  try {
    return res.status;
  } finally {
    // Whatever the caller does with the status, stop the run: with no worker serving its nodes it would otherwise
    // stay running, and workflow runs cannot be deleted.
    if (workflowId) {
      t.post(cfg.apiServer, `${WF}/${encodeURIComponent(workflowId)}/terminate?reason=system-test`, null, { endpoint: 'registry_workflow_terminate' });
    }
  }
}

/** k6's `sleep` takes seconds; the helpers in lib/registry.js work in milliseconds. */
const sleepMs = (ms) => sleep(ms / 1000);

/** pollUntil with the k6 clock and sleep. */
export function pollPalette({ read, isDone, timeoutMs, intervalMs }) {
  return pollUntil({ read, isDone, timeoutMs, intervalMs, now: Date.now, sleep: sleepMs });
}

/** observe with the k6 clock and sleep. */
export function observePalette({ read, isHealthy, durationMs, intervalMs }) {
  return observe({ read, isHealthy, durationMs, intervalMs, now: Date.now, sleep: sleepMs });
}
