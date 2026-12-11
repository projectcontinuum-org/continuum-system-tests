// Node run folders: every worker attempt (first run, retry, loop iteration) stores its outputs in its own execution
// folder, `{remote}<workflowId>/<nodeId>/<executionFolder>/output.<port>.parquet`, with the folder named
// `<yyyyMMdd>T<HHmmssSSS>Z-<uuid v4>` in UTC. The run record names that folder, and the unchanged
// `/api/v1/data/{workflowId}/nodes/{nodeId}/outputs/{outputId}` reads the execution the record names (another tenant
// gets 404). Three runs:
//   - one-node chain (the AnomalyDetector fixture): every stored reference has the folder, is readable, is hidden;
//   - a loop whose member runs 3 times: the member's final reference has a folder and is readable;
//   - a Kotlin Script node that fails retriably on attempt 1 and succeeds on attempt 2 (node retry options): it
//     writes both attempts' folder names into its output, which must differ, and the reference names attempt 2's.
//     It reads `ExecutionContext.nodeExecution` through the script's `flow` object by reflection (the only way a
//     script sees it) and uses a marker file in the worker's /tmp, removed on attempt 2. Skipped when the Kotlin
//     Script node is not registered.
// k6 cannot list object storage: the suite logs `FOLDERS <label> <workflowId>` lines, so the folders in MinIO (one per
// loop iteration, nothing deleted) can be checked with the aws CLI afterwards (see README).
//   ./run.sh suites/api/node-run-folders.js
import { check, fail, sleep } from 'k6';
import encoding from 'k6/encoding';
import { cfg } from '../../lib/config.js';
import { tenant, tenantIds } from '../../lib/tenant.js';
import { FIXTURE_NODES, missingNodes } from '../../lib/capabilities.js';
import { expectHidden, outputPath, startWorkflow, waitForRecord, waitForTerminal } from '../../lib/workflows.js';
import { LOOP_NODE_MODEL, edge, nodeTemplates, workflowNode, workflowOf } from '../../lib/loopmodel.js';
import { KOTLIN_SCRIPT_NODE_MODEL, cheapLimitLoop } from '../../lib/loopscenarios.js';
import { executionFolderOf, flattenTree, isExecutionFolderName, isTerminal, newRunId, safeJson, storedReferenceEntriesOf } from '../../lib/util.js';

export const options = {
  vus: 1,
  iterations: 1,
  setupTimeout: '300s',
  thresholds: { checks: ['rate==1'], isolation_violations: ['count==0'] },
};

const templates = nodeTemplates(JSON.parse(open('../../fixtures/workflows/anomaly-detector.json')));
const NE = '/api/v1/node-explorer';

export function setup() {
  const runId = cfg.runId || newRunId();
  const [owner, other] = tenantIds(runId, ['folders', 'folders-other']);
  const t = tenant(owner);
  const missing = missingNodes(t, FIXTURE_NODES);
  if (missing.length > 0) {
    fail(`feature-base worker is not serving: ${missing.join(', ')}`);
  }
  const deadline = Date.now() + cfg.loopRegistrationTimeoutSec * 1000;
  while (missingNodes(t, [LOOP_NODE_MODEL]).length > 0) {
    if (Date.now() > deadline) {
      fail(`the built-in Loop is not registered after ${cfg.loopRegistrationTimeoutSec}s`);
    }
    sleep(2);
  }
  const loop = flattenTree(safeJson(t.get(cfg.apiServer, `${NE}/search?query=Loop`).body)).find((i) => i.id === LOOP_NODE_MODEL);
  const kotlin = missingNodes(t, [KOTLIN_SCRIPT_NODE_MODEL]).length === 0
    ? flattenTree(safeJson(t.get(cfg.apiServer, `${NE}/search?query=Kotlin`).body)).find((i) => i.id === KOTLIN_SCRIPT_NODE_MODEL)
    : undefined;
  return { runId, owner, other, registeredLoop: loop ? loop.nodeInfo : undefined, kotlinScript: kotlin ? kotlin.nodeInfo : undefined };
}

export default function (d) {
  const t = tenant(d.owner);
  const o = tenant(d.other);
  oneNodeChecks(t, o, d);
  loopChecks(t, o, d);
  retryChecks(t, d);
  noValueChecks(t, d);
}

/** Every stored reference of `record` with its execution folder (undefined when it has none or a malformed one). */
function foldersOf(record) {
  return storedReferenceEntriesOf(record).map((e) => ({ ...e, folder: executionFolderOf(e.reference, record.workflowId, e.nodeId) }));
}

function readable(t, workflowId, entry) {
  return t.get(cfg.apiServer, outputPath(workflowId, entry, 0, 1), { endpoint: 'folders_output' });
}

function finalRecord(t, workflowId, startedAt, expectRefs) {
  waitForTerminal(t, workflowId, startedAt);
  return waitForRecord(t, workflowId, (r) => isTerminal(r.status) && storedReferenceEntriesOf(r).length >= expectRefs, 45) || {};
}

// A plain run
function oneNodeChecks(t, o, d) {
  const { workflowId, startedAt } = startWorkflow(t, d.runId);
  if (!workflowId) {
    return;
  }
  console.log(`FOLDERS chain ${workflowId}`);
  const record = finalRecord(t, workflowId, startedAt, 4);
  const entries = foldersOf(record);
  check(record, {
    'a run is FINISHED and stores outputs': (r) => r.status === 'FINISHED' && entries.length > 0,
    'every stored reference is {remote}<workflowId>/<nodeId>/<executionFolder>/output.<port>.parquet': () =>
      entries.length > 0 && entries.every((e) => !!e.folder),
    'every execution folder is <yyyyMMdd>T<HHmmssSSS>Z-<uuid v4> and contains no colon': () =>
      entries.length > 0 && entries.every((e) => isExecutionFolderName(e.folder) && e.folder.indexOf(':') < 0),
    'the nodes of one run have different execution folders': () => {
      const perNode = {};
      for (const e of entries) {
        perNode[e.nodeId] = e.folder;
      }
      const folders = Object.values(perNode);
      return folders.length > 1 && new Set(folders).size === folders.length;
    },
    'the ports of one node share the folder of that execution': () =>
      entries.every((e) => entries.filter((x) => x.nodeId === e.nodeId).every((x) => x.folder === e.folder)),
  });
  for (const e of entries) {
    const own = readable(t, workflowId, e);
    const body = safeJson(own.body) || {};
    check(own, {
      [`the owner reads ${e.nodeId}/${e.outputId} through the unchanged URL (200 with rows)`]: (r) =>
        r.status === 200 && Array.isArray(body.data) && body.data.length > 0,
    });
    expectHidden(o.get(cfg.apiServer, outputPath(workflowId, e, 0, 1), { endpoint: 'folders_output_other' }),
      `output ${e.nodeId}/${e.outputId} stored in an execution folder`, o.id);
  }
  // Positive control after the refusal: the owner still reads.
  if (entries.length > 0) {
    check(readable(t, workflowId, entries[0]), { 'the owner still reads the output after the other tenant was refused': (r) => r.status === 200 });
  }
}

// A loop member that runs in 3 iterations
function loopChecks(t, o, d) {
  if (!d.registeredLoop) {
    check(d, { 'the built-in Loop node info was found': () => false });
    return;
  }
  const model = cheapLimitLoop({ runId: d.runId, tenant: d.owner, label: 'folders-loop', templates, registeredLoop: d.registeredLoop }, 3);
  const startedAt = Date.now();
  const res = t.post(cfg.apiServer, '/api/v1/workflow', model, { endpoint: 'folders_loop_start' });
  const workflowId = res.status === 200 ? (safeJson(res.body) || {}).workflowId : undefined;
  check(res, { 'the 3-iteration loop run starts (200)': () => !!workflowId });
  if (!workflowId) {
    return;
  }
  console.log(`FOLDERS loop ${workflowId}`);
  const record = finalRecord(t, workflowId, startedAt, 3);
  const entries = foldersOf(record);
  const member = entries.find((e) => e.nodeId === 'score' && e.outputId === 'data');
  check(record, {
    'the loop run is FINISHED (stopped at its limit of 3 with a warning)': (r) => r.status === 'FINISHED',
    "the loop member's final reference names an execution folder": () => !!member && !!member.folder,
    'every stored reference of the loop run names an execution folder': () => entries.length > 0 && entries.every((e) => !!e.folder),
  });
  if (member) {
    check(readable(t, workflowId, member), { "the loop member's final output is readable (200)": (r) => r.status === 200 });
    expectHidden(o.get(cfg.apiServer, outputPath(workflowId, member, 0, 1), { endpoint: 'folders_loop_other' }), "the loop member's output", o.id);
  }
}

// A retried attempt works in a new folder and the reference names the attempt that succeeded
function retryChecks(t, d) {
  if (!d.kotlinScript) {
    console.warn(`SKIP: ${KOTLIN_SCRIPT_NODE_MODEL} is not registered: the retry folder checks do not run`);
    return;
  }
  const marker = `/tmp/systest-${d.runId}-retry-marker`;
  const script = [
    'val ctx = flow.javaClass.getDeclaredField("executionContext").apply { isAccessible = true }.get(flow) as org.projectcontinuum.core.commons.context.ExecutionContext',
    'val folder = ctx.nodeExecution?.folderName ?: "none"',
    `val marker = java.io.File("${marker}")`,
    'if (!marker.exists()) { marker.writeText(folder); throw IllegalStateException("attempt 1 fails on purpose") }',
    'val first = marker.readText(); marker.delete(); first + "|" + folder',
  ].join('\n');
  const seed = workflowNode({ id: 'seed', template: templates.CreateTableNodeModel, properties: { jsonArrayString: '[{"value": 1}]' } });
  const retried = workflowNode({ id: 'retried', template: d.kotlinScript, properties: { script }, x: 300 });
  retried.data.retryOptions = { initialIntervalSeconds: 1, maximumAttempts: 3 };
  const model = workflowOf({ runId: d.runId, tenant: d.owner, label: 'folders-retry', nodes: [seed, retried], edges: [edge('seed', 'data', 'retried', 'data')] });
  const startedAt = Date.now();
  const res = t.post(cfg.apiServer, '/api/v1/workflow', model, { endpoint: 'folders_retry_start' });
  const workflowId = res.status === 200 ? (safeJson(res.body) || {}).workflowId : undefined;
  check(res, { 'the retried-node run starts (200)': () => !!workflowId });
  if (!workflowId) {
    return;
  }
  console.log(`FOLDERS retry ${workflowId}`);
  const record = finalRecord(t, workflowId, startedAt, 2);
  const entry = foldersOf(record).find((e) => e.nodeId === 'retried' && e.outputId === 'data');
  const page = entry ? safeJson(readable(t, workflowId, entry).body) || {} : {};
  const cell = ((page.data || [])[0] || []).find((c) => c.name === 'script_result');
  const [first, second] = cell ? encoding.b64decode(cell.value, 'std', 's').split('|') : [];
  check(record, {
    'the run with a node that failed on attempt 1 is FINISHED': (r) => r.status === 'FINISHED',
    'attempt 1 and attempt 2 saw valid execution folder names': () => isExecutionFolderName(first) && isExecutionFolderName(second),
    'the retried attempt got a different execution folder than attempt 1': () => !!first && !!second && first !== second,
    'the stored reference names the folder of attempt 2 (the one that succeeded)': () => !!entry && entry.folder === second,
  });
}

// A Kotlin Script whose script ends in a declaration has no value: the node must not fail, the run is FINISHED and the
// result cell is empty (it used to fail the run).
function noValueChecks(t, d) {
  if (!d.kotlinScript) {
    console.warn(`SKIP: ${KOTLIN_SCRIPT_NODE_MODEL} is not registered: the no-value script check does not run`);
    return;
  }
  const seed = workflowNode({ id: 'seed', template: templates.CreateTableNodeModel, properties: { jsonArrayString: '[{"value": 1}, {"value": 2}]' } });
  const quiet = workflowNode({ id: 'quiet', template: d.kotlinScript, properties: { script: 'val unused = 1' }, x: 300 });
  const model = workflowOf({ runId: d.runId, tenant: d.owner, label: 'folders-no-value', nodes: [seed, quiet], edges: [edge('seed', 'data', 'quiet', 'data')] });
  const startedAt = Date.now();
  const res = t.post(cfg.apiServer, '/api/v1/workflow', model, { endpoint: 'folders_novalue_start' });
  const workflowId = res.status === 200 ? (safeJson(res.body) || {}).workflowId : undefined;
  check(res, { 'the no-value script run starts (200)': () => !!workflowId });
  if (!workflowId) {
    return;
  }
  const record = finalRecord(t, workflowId, startedAt, 2);
  const entry = foldersOf(record).find((e) => e.nodeId === 'quiet' && e.outputId === 'data');
  const page = entry ? safeJson(readable(t, workflowId, entry).body) || {} : {};
  const rows = page.data || [];
  const results = rows.map((row) => row.find((c) => c.name === 'script_result'));
  check(record, {
    'a Kotlin Script that returns no value: the run is FINISHED': (r) => r.status === 'FINISHED',
    'a Kotlin Script that returns no value: the node stores its output': () => !!entry && page.totalElements === 2,
    'a Kotlin Script that returns no value: the script_result cell is empty': () => results.length >= 1 && results.every((c) => !!c && (c.value === '' || encoding.b64decode(c.value, 'std', 's') === '')),
  });
}
