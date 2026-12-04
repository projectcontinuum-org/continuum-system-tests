import { check, sleep } from 'k6';
import { cfg } from './config.js';
import { isolationViolations, workflowE2eMs, workflowStartMs, workflowSuccess } from './metrics.js';
import { isTerminal, renameWorkflow, safeJson } from './util.js';

const fixture = JSON.parse(open('../fixtures/workflows/anomaly-detector.json'));

let counter = 0;

/** Starts a fresh copy of the AnomalyDetector fixture as `t`. Returns {workflowId, res}. */
export function startWorkflow(t, runId) {
  counter += 1;
  const model = renameWorkflow(fixture, { runId, tenant: t.id, n: counter });
  const started = Date.now();
  const res = t.post(cfg.apiServer, '/api/v1/workflow', model, { endpoint: 'workflow_start' });
  workflowStartMs.add(Date.now() - started, { tenant: t.id });
  const ok = check(res, { 'start returns 200': (r) => r.status === 200 }, { tenant: t.id });
  const workflowId = ok ? (safeJson(res.body) || {}).workflowId : undefined;
  return { workflowId, res, startedAt: started };
}

/**
 * Reads the run record of a workflow as `t`. Returns {code, status} where status is the run status (PENDING, STARTED,
 * RUNNING, FINISHED, FAILED, CANCELLED, TERMINATED) or undefined when the record did not answer 200. The record is
 * written before the workflow starts and kept current by the message-bridge, so it can lag the run by a moment;
 * callers poll.
 */
export function getStatus(t, workflowId) {
  const res = t.get(cfg.apiServer, `/api/v1/workflow-runs/${encodeURIComponent(workflowId)}`, {
    endpoint: 'run_status',
  });
  const body = res.status === 200 ? safeJson(res.body) : undefined;
  return { code: res.status, status: body ? body.status : undefined };
}

/** Polls until the workflow is terminal or the timeout passes. Records e2e latency and success metrics. */
export function waitForTerminal(t, workflowId, startedAt) {
  const deadline = Date.now() + cfg.workflowTimeoutSec * 1000;
  let last;
  while (Date.now() < deadline) {
    last = getStatus(t, workflowId);
    if (last.status && isTerminal(last.status)) {
      workflowE2eMs.add(Date.now() - startedAt, { tenant: t.id });
      workflowSuccess.add(last.status === 'FINISHED', { tenant: t.id });
      return last.status;
    }
    sleep(cfg.pollIntervalSec);
  }
  workflowSuccess.add(false, { tenant: t.id });
  return last && last.status ? last.status : 'TIMEOUT';
}

/** A fresh copy of the shared fixture workflow, named for this run and tenant. */
export function workflowModel(runId, tenantId, n) {
  return renameWorkflow(fixture, { runId, tenant: tenantId, n });
}

/**
 * Polls GET /workflow-runs/{id} until `predicate(record)` holds or the timeout passes. Returns the last record read
 * (undefined if it never answered 200). The run record is written asynchronously by the message-bridge, so values
 * such as status FINISHED or the stored output paths can lag the Temporal status by a moment.
 */
export function waitForRecord(t, workflowId, predicate, timeoutSec = 30) {
  const deadline = Date.now() + timeoutSec * 1000;
  let record;
  while (Date.now() < deadline) {
    const res = t.get(cfg.apiServer, `/api/v1/workflow-runs/${encodeURIComponent(workflowId)}`, { endpoint: 'run_get' });
    record = res.status === 200 ? safeJson(res.body) : undefined;
    if (record && predicate(record)) {
      return record;
    }
    sleep(cfg.pollIntervalSec);
  }
  return record;
}

/**
 * Path of a node output page. Outputs are addressed by the run's workflow id (what `POST /api/v1/workflow` returns,
 * or the `workflowId` of a scheduled run's record); `o` is a parsed stored path {nodeId, outputId}.
 */
export function outputPath(workflowId, o, page = 0, pageSize = 10) {
  return `/api/v1/data/${encodeURIComponent(workflowId)}/nodes/${encodeURIComponent(o.nodeId)}` +
    `/outputs/${encodeURIComponent(o.outputId)}?page=${page}&pageSize=${pageSize}`;
}

/**
 * Asserts that `res` shows tenant isolation: the caller must not see another tenant's resource.
 * `ok` is true when the status is one of `allowed` (404 for "not yours"). Any other code counts as a violation.
 */
export function expectHidden(res, name, tenantId, allowed = [404]) {
  const ok = allowed.includes(res.status);
  if (!ok) {
    isolationViolations.add(1, { tenant: tenantId, check: name });
  }
  check(res, { [`${name}: hidden from other tenant (${allowed.join('/')})`]: () => ok }, { tenant: tenantId });
  return ok;
}
