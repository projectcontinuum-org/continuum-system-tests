// api-server: /api/v1/workflow (start, cancel, terminate). Run state is read from /api/v1/workflow-runs (runs.js).
// One workflow is started in setup() and reused for the read checks. Run against the compose stack:
//   ./run.sh suites/api/workflow.js
import { check, fail } from 'k6';
import { cfg } from '../../lib/config.js';
import { tenant, tenantIds } from '../../lib/tenant.js';
import { FIXTURE_NODES, missingNodes } from '../../lib/capabilities.js';
import { getStatus, startWorkflow, waitForTerminal, workflowModel } from '../../lib/workflows.js';
import {
  WORKFLOW_SUPPORTED_VERSION_MAX,
  WORKFLOW_SUPPORTED_VERSION_MIN,
  isProblemJson,
  newRunId,
  safeJson,
  withRawVersion,
} from '../../lib/util.js';

export const options = {
  vus: 1,
  iterations: 1,
  thresholds: { checks: ['rate==1'] },
};

export function setup() {
  const runId = cfg.runId || newRunId();
  const [owner] = tenantIds(runId, ['wf']);
  const t = tenant(owner);

  const missing = missingNodes(t, FIXTURE_NODES);
  if (missing.length > 0) {
    fail(`feature-base worker is not serving: ${missing.join(', ')}`);
  }
  const { workflowId, startedAt } = startWorkflow(t, runId);
  if (!workflowId) {
    fail('workflow did not start');
  }
  const final = waitForTerminal(t, workflowId, startedAt);
  return { runId, owner, workflowId, final };
}

export default function (d) {
  const t = tenant(d.owner);
  const A = cfg.apiServer;
  const W = '/api/v1/workflow';
  const wf = encodeURIComponent(d.workflowId);

  check(d, { 'setup: workflow reached FINISHED': (x) => x.final === 'FINISHED' });

  // --- start: input validation
  const badBody = t.post(A, W, { nope: 1 }, { endpoint: 'start_bad_body' });
  check(badBody, { 'start with a body missing required fields is 400': (r) => r.status === 400 });
  const notJson = t.post(A, W, 'garbage', { endpoint: 'start_not_json' });
  check(notJson, { 'start with a non-JSON body is 400': (r) => r.status === 400 });

  // --- start / validate: the workflow format version. A workflow without `version` cannot be read (400), a `version`
  // that is not a JSON integer (1.9, 1.0, 1e0, "1", true, null, [], {}, 2147483648) is refused as the body is read
  // (400 whose detail says it must be an integer), a version the server does not accept is an invalid workflow (400
  // on start, `valid: false` on validate), and a workflow carries no `id` of its own: the server assigns the run's id.
  workflowVersionChecks(t, d.runId, d.owner);

  // --- cancel / terminate. Both signal the running workflow, so:
  //   - an unknown id is 404 (never a silent 204),
  //   - a FINISHED workflow is also 404: Temporal has nothing to signal, and the service rethrows that,
  //   - a RUNNING workflow owned by the caller is 204.
  check(t.post(A, `${W}/does-not-exist/cancel`, null), { 'cancel of an unknown id is 404': (r) => r.status === 404 });
  check(t.post(A, `${W}/does-not-exist/terminate`, null), { 'terminate of an unknown id is 404': (r) => r.status === 404 });
  check(t.post(A, `${W}/${wf}/cancel`, null), { 'cancel of a finished workflow is 404 (nothing to signal)': (r) => r.status === 404 });
  check(t.post(A, `${W}/${wf}/terminate`, null), { 'terminate of a finished workflow is 404 (nothing to signal)': (r) => r.status === 404 });
  // A finished workflow stays finished: a rejected cancel must not change its final status.
  check(getStatus(t, d.workflowId), { 'a rejected cancel leaves a FINISHED workflow FINISHED': (s) => s.status === 'FINISHED' });

  for (const action of ['cancel', 'terminate']) {
    // Start a fresh workflow and stop it at once. It takes a few seconds to run, so it is still running here.
    const running = startWorkflow(t, d.runId);
    if (!running.workflowId) {
      fail(`could not start a workflow to ${action}`);
    }
    const id = encodeURIComponent(running.workflowId);
    check(t.post(A, `${W}/${id}/${action}?reason=system-test`, null, { endpoint: action }), {
      [`${action} of a running owned workflow is 204`]: (r) => r.status === 204,
    });
    // The hard stop is deferred by a grace period, so the workflow may still complete first. Either way it must
    // reach a terminal status; this proves it is not left running or stuck.
    const final = waitForTerminal(t, running.workflowId, running.startedAt);
    check(final, { [`a workflow that was sent ${action} reaches a terminal status`]: (s) => s !== 'TIMEOUT' });
  }
}

/**
 * The workflow format version contract on start and validate. Each refused start must return no `workflowId`
 * (nothing is started or stored); the accepted shape is the fixture with `version` set and no `id`. A missing
 * `version`, a `version` that is not a JSON integer and a version outside the supported range are each refused in
 * their own way (see the checks below).
 */
function workflowVersionChecks(t, runId, owner) {
  const A = cfg.apiServer;
  const W = '/api/v1/workflow';

  // A fixture copy with the given `version` member: `undefined` removes the member, anything else replaces it.
  const withVersion = (label, version) => {
    const model = workflowModel(runId, owner, `version-${label}`);
    if (version === undefined) {
      delete model.version;
    } else {
      model.version = version;
    }
    return model;
  };

  // The accepted shape carries no workflow-level id.
  check(withVersion('shape', WORKFLOW_SUPPORTED_VERSION_MAX), {
    'a workflow has the newest supported version and no id of its own': (m) => m.version === WORKFLOW_SUPPORTED_VERSION_MAX && m.id === undefined,
  });

  // A body without `version` cannot be read: 400 on start and on validate.
  const missingStart = t.post(A, W, withVersion('missing', undefined), { endpoint: 'start_version_missing' });
  check(missingStart, {
    'start without a version is 400': (r) => r.status === 400,
    'start without a version returns no workflow id': (r) => (safeJson(r.body) || {}).workflowId === undefined,
  });
  check(t.post(A, `${W}/validate`, withVersion('missing-validate', undefined), { endpoint: 'validate_version_missing' }), {
    'validate without a version is 400': (r) => r.status === 400,
  });

  // A version that is not a JSON integer is refused as the body is read (400), not rounded or converted.
  nonIntegerVersionChecks(t, runId, owner);

  // A version outside the supported range (below the minimum, above the maximum, zero or negative) is an invalid
  // workflow; the set drops duplicates when the minimum is 1 (so minimum - 1 is 0).
  const refusedVersions = [...new Set([WORKFLOW_SUPPORTED_VERSION_MIN - 1, WORKFLOW_SUPPORTED_VERSION_MAX + 1, 0, -1])];
  for (const version of refusedVersions) {
    const startRes = t.post(A, W, withVersion(`v${version}`, version), { endpoint: 'start_version_unsupported' });
    check(startRes, {
      [`start with version ${version} is 400`]: (r) => r.status === 400,
      [`start with version ${version} returns no workflow id`]: (r) => (safeJson(r.body) || {}).workflowId === undefined,
    });
    const validateRes = t.post(A, `${W}/validate`, withVersion(`validate-v${version}`, version), { endpoint: 'validate_version_unsupported' });
    const report = safeJson(validateRes.body) || {};
    check(validateRes, {
      [`validate with version ${version} answers 200 with valid false`]: (r) => r.status === 200 && report.valid === false,
      [`validate with version ${version} reports an error`]: () => Array.isArray(report.errors) && report.errors.length > 0,
    });
  }

  // Every version in the supported range, both ends included, is accepted by validate (a dry run starts nothing).
  for (let version = WORKFLOW_SUPPORTED_VERSION_MIN; version <= WORKFLOW_SUPPORTED_VERSION_MAX; version += 1) {
    const okValidate = t.post(A, `${W}/validate`, withVersion(`ok-v${version}`, version), { endpoint: 'validate_version_ok' });
    check(okValidate, {
      [`validate with the supported version ${version} is 200 and valid`]: (r) => r.status === 200 && (safeJson(r.body) || {}).valid === true,
    });
  }
}

/**
 * A `version` that is not a JSON integer is refused on start and on validate. The body cannot be read, so both answer
 * 400 "Bad Request" (validate included: only an invalid workflow is a 200), and the detail names `version` and says
 * it must be an integer. Jackson's own reader would have turned 1.9, 1.0, 1e0 and "1" into 1, so a regression to that
 * reading shows up here as a 200 or a started run. The body text is built with `withRawVersion` because
 * `JSON.stringify` cannot write 1.0 or 1e0.
 */
function nonIntegerVersionChecks(t, runId, owner) {
  const A = cfg.apiServer;
  const W = '/api/v1/workflow';
  // Decimals (even 1.0 and 1e0), a numeric string, a boolean, null, an array, an object and an integer beyond 32 bits
  const nonIntegerTokens = ['1.9', '1.0', '1e0', '"1"', 'true', 'null', '[]', '{}', '2147483648'];
  const endpoints = [
    { label: 'start', path: W, tag: 'start_version_not_integer' },
    { label: 'validate', path: `${W}/validate`, tag: 'validate_version_not_integer' },
  ];

  nonIntegerTokens.forEach((token, index) => {
    for (const { label, path, tag } of endpoints) {
      // The fixture with the token as its `version`, sent exactly as written
      const body = withRawVersion(workflowModel(runId, owner, `version-raw-${label}-${index}`), token);
      const res = t.postRaw(A, path, body, 'application/json', { endpoint: tag });
      const problem = safeJson(res.body) || {};
      check(res, {
        [`${label} with version ${token} is 400 problem+json "Bad Request"`]: (r) =>
          r.status === 400 && isProblemJson(r.headers['Content-Type']) && problem.title === 'Bad Request',
        [`${label} with version ${token} says "version" must be an integer`]: () =>
          typeof problem.detail === 'string' && problem.detail.indexOf('version') >= 0 && problem.detail.indexOf('integer') >= 0,
        [`${label} with version ${token} has one errors entry equal to the detail and no warnings`]: () =>
          Array.isArray(problem.errors) && problem.errors.length === 1 && problem.errors[0].message === problem.detail &&
          Array.isArray(problem.warnings) && problem.warnings.length === 0,
        [`${label} with version ${token} returns no workflow id`]: () => problem.workflowId === undefined,
      });
    }
  });
}
