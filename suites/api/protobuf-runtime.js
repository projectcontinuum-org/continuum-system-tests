// Runtime check that the platform's single protobuf line works end to end on the running stack. Run it with
//   make protobuf-runtime
// which runs this suite and then scans the container logs (scripts/protobuf-logscan.sh); k6 cannot read docker logs, so
// the scan is a separate step and this suite alone only proves the behaviour below.
//
// What it exercises (everything goes through the api-server, as a client would):
//   1. A workflow served by the feature-base worker runs its activities to FINISHED and its node outputs are stored
//      (activity payloads, Parquet input/output). While it runs the worker reports node progress to the orchestration
//      service through the `updateNodeProgressSignal` signal, so a FINISHED run with a current run record proves that
//      signal path.
//   2. A second run is cancelled while it is running (the api-server notifies the run, then cancels it in Temporal) and
//      must reach a terminal status within the timeout: the cancellation path.
//
// What it does NOT exercise: the `getWorkflowSnapshot` query. The API offers no endpoint that sends a query to a
// running workflow, so nothing here can reach it. It is covered by the Temporal test-environment unit test
// `ContinuumWorkflowTest` in continuum-platform-core (module continuum-orchestration-service), not invented here.
import { check, fail } from 'k6';
import { cfg } from '../../lib/config.js';
import { tenant, tenantIds } from '../../lib/tenant.js';
import { FIXTURE_NODES, missingNodes } from '../../lib/capabilities.js';
import { getStatus, startWorkflow, waitForRecord, waitForTerminal } from '../../lib/workflows.js';
import { newRunId, outputsOf } from '../../lib/util.js';

export const options = {
  vus: 1,
  iterations: 1,
  thresholds: { checks: ['rate==1'] },
};

export default function () {
  // --- Preconditions: one tenant, and the worker must serve the fixture nodes (otherwise the run cannot finish)
  const runId = cfg.runId || newRunId();
  const [owner] = tenantIds(runId, ['pb']);
  const t = tenant(owner);
  const missing = missingNodes(t, FIXTURE_NODES);
  if (missing.length > 0) {
    fail(`feature-base worker is not serving: ${missing.join(', ')}`);
  }

  // --- 1. Run to FINISHED with stored output (activities, progress signal, Parquet input/output)
  const finishing = startWorkflow(t, runId);
  if (!finishing.workflowId) {
    fail('workflow did not start');
  }
  const finalStatus = waitForTerminal(t, finishing.workflowId, finishing.startedAt);
  check(finalStatus, { 'a worker-served workflow reaches FINISHED': (s) => s === 'FINISHED' });
  // The run record is written asynchronously by the message-bridge, so wait until the stored outputs appear in it.
  const record = waitForRecord(t, finishing.workflowId, (r) => outputsOf(r).length > 0, 45);
  check(record, {
    'the finished run record lists stored node outputs': (r) => !!r && outputsOf(r).length > 0,
    'the finished run record has status FINISHED': (r) => !!r && r.status === 'FINISHED',
  });

  // --- 2. Cancel a running workflow: it must end in a terminal status, never stay running
  const cancelling = startWorkflow(t, runId);
  if (!cancelling.workflowId) {
    fail('could not start a workflow to cancel');
  }
  const cancelRes = t.post(cfg.apiServer, `/api/v1/workflow/${encodeURIComponent(cancelling.workflowId)}/cancel?reason=system-test`, null, { endpoint: 'cancel' });
  // The run takes a few seconds, so it is still running here: 204. A 404 would mean it already finished (nothing to cancel).
  check(cancelRes, { 'cancel of a running workflow is 204': (r) => r.status === 204 });
  const cancelledStatus = waitForTerminal(t, cancelling.workflowId, cancelling.startedAt);
  // The hard stop is deferred by a grace period, so the run may still complete first; any terminal status proves the
  // cancellation did not leave it stuck.
  check(cancelledStatus, { 'a cancelled workflow reaches a terminal status': (s) => s !== 'TIMEOUT' });
  check(getStatus(t, cancelling.workflowId), { 'the cancelled run record answers 200': (s) => s.code === 200 });
}
