// api-server: /api/v1/workflow/schedule (create, get, list, pause, unpause, trigger, delete).
// Schedules use a far-future cron, so they never fire on their own; `trigger` is the only thing that starts a run.
// The triggered run is followed to its end and its node output is read by the run record's `workflowId`: a scheduled
// run's id is chosen by Temporal (`<scheduleId>-<time>`), and its outputs are stored under that id too.
// A schedule is stored under a plain label with the real workflow path as its workflow name (nothing encodes the path
// into the schedule name). Its runs carry that path as `workflowUri` and the schedule's id as `scheduleId`, and the run
// list is split into groups by the `scheduleId` filters a client such as the workbench sends: one schedule
// (`scheduleId=="<id>"`), all scheduled runs (`=isnotnull=true`) and runs started directly or whose schedule was
// deleted (`=isnull=true`; deleting a schedule clears the link on its runs).
//   ./run.sh suites/api/schedules.js
import { check, fail, sleep } from 'k6';
import { cfg } from '../../lib/config.js';
import { tenant, tenantIds } from '../../lib/tenant.js';
import { FIXTURE_NODES, missingNodes } from '../../lib/capabilities.js';
import { outputPath, waitForRecord, workflowModel } from '../../lib/workflows.js';
import { isTerminal, newRunId, outputsOf, pageContent, safeJson, storedReferencesOf, storedUnder } from '../../lib/util.js';

export const options = {
  vus: 1,
  iterations: 1,
  thresholds: { checks: ['rate==1'] },
};

const S = '/api/v1/workflow/schedule';
const NEVER = '0 0 1 1 *'; // 1 January 00:00: nothing fires during a test run
const RUNS = '/api/v1/workflow-runs';
// A scheduled run's workflow id is `<scheduleId>-<time to the second>`: two triggers of one schedule inside the same
// second would collide, so the second trigger waits at least this long after the first.
const MIN_SECONDS_BETWEEN_TRIGGERS = 2;
const NULL_SCHEDULE_ID = 'scheduleId=isnull=true';
const ANY_SCHEDULE_ID = 'scheduleId=isnotnull=true';

/** An RSQL string value in double quotes, the way the workbench writes every value it puts in a filter. */
function quoted(value) {
  return `"${value}"`;
}

/** The filter that narrows the run list to one workflow path. */
function ofWorkflow(path) {
  return `workflowUri==${quoted(path)}`;
}

/** The filter that narrows the run list to the runs of one schedule, written exactly as the workbench writes it. */
function ofSchedule(scheduleId) {
  return `scheduleId==${quoted(scheduleId)}`;
}

/** A far-future instant (ISO-8601, whole seconds): no run was updated at or after it. */
function futureInstant() {
  return new Date(Date.now() + 24 * 3600 * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/**
 * Lists the caller's runs with an RSQL filter, as the workbench's Runs tree does. Returns the HTTP status, the page
 * content (empty unless the call answered 200) and the page metadata (`size`, `number`, `totalElements`, `totalPages`).
 */
function runsWhere(t, filter, size = 50, page = 0) {
  const path = `${RUNS}?filter=${encodeURIComponent(filter)}&size=${size}&page=${page}`;
  const res = t.get(cfg.apiServer, path, { endpoint: 'sched_runs' });
  const body = res.status === 200 ? safeJson(res.body) : undefined;
  return { status: res.status, content: pageContent(body), page: (body && body.page) || {} };
}

/** Polls the run list until `filter` matches at least `count` runs or the timeout passes; returns the last answer. */
function waitForRuns(t, filter, count) {
  const deadline = Date.now() + cfg.workflowTimeoutSec * 1000;
  let answer = runsWhere(t, filter);
  while (answer.content.length < count && Date.now() < deadline) {
    sleep(cfg.pollIntervalSec);
    answer = runsWhere(t, filter);
  }
  return answer;
}

/** The workflow ids of a list of run summaries. */
function idsOf(runs) {
  return runs.map((r) => r.workflowId);
}

/** Starts the workflow `model` directly (no schedule) and waits until its run record is readable. */
function startDirectRun(t, model) {
  const res = t.post(cfg.apiServer, '/api/v1/workflow', model, { endpoint: 'sched_direct_start' });
  const workflowId = (safeJson(res.body) || {}).workflowId;
  check(res, { 'a run started directly answers 200 with its workflow id': (r) => r.status === 200 && !!workflowId });
  if (workflowId) {
    waitForRecord(t, workflowId, (r) => !!r, cfg.workflowTimeoutSec);
  }
  return workflowId;
}

/** Waits until a trigger would land in a different second than the one at `firstTriggerAt` (epoch milliseconds). */
function waitBeforeNextTrigger(firstTriggerAt) {
  const waitMs = MIN_SECONDS_BETWEEN_TRIGGERS * 1000 - (Date.now() - firstTriggerAt);
  if (waitMs > 0) {
    sleep(waitMs / 1000);
  }
}

/** True when a run summary has no schedule link (the API omits the field or sends null). */
function hasNoSchedule(run) {
  return run.scheduleId === null || run.scheduleId === undefined;
}

/**
 * A schedule is stored under the label the client sent, with the real workflow path as its workflow name: nothing is
 * appended to either, so no client has to build or parse an encoded name.
 */
function checkStoredAsSent(schedule, label, path) {
  const model = schedule.continuumWorkflowModel || {};
  check(schedule, {
    'the schedule keeps the plain label it was created with as its name': (s) => s.name === label,
    'the schedule\'s workflow name is the real workflow path': () => model.name === path,
    'neither the schedule name nor its workflow name carries a ".schedule" suffix': (s) =>
      String(s.name).indexOf('.schedule') < 0 && String(model.name).indexOf('.schedule') < 0,
  });
}

/**
 * The run of a trigger belongs to the workflow's own path (the same `workflowUri` a direct run has) and to the
 * schedule (`scheduleId`), so manual and scheduled runs of one workflow share one workflow entry.
 */
function checkScheduledRunIdentity(run, path, scheduleId) {
  check(run, {
    'the triggered run\'s workflowUri is the real workflow path': (r) => !!r && r.workflowUri === path,
    'the triggered run\'s scheduleId is the schedule\'s id': (r) => !!r && r.scheduleId === scheduleId,
  });
}

/**
 * The three `scheduleId` filters a client combines with a workflow path to build run groups: one schedule (quoted and
 * unquoted), all scheduled runs, and the runs without a schedule. Also the documented 400 for `==null`, and that a
 * time clause is combined with a group filter by `;`.
 */
function checkGroupFilters(t, ctx) {
  const inWorkflow = ofWorkflow(ctx.path);
  const manual = runsWhere(t, `${inWorkflow};${NULL_SCHEDULE_ID}`);
  const ofOne = runsWhere(t, `${inWorkflow};${ofSchedule(ctx.scheduleId)}`);
  const ofOneUnquoted = runsWhere(t, `${inWorkflow};scheduleId==${ctx.scheduleId}`);
  const scheduled = runsWhere(t, `${inWorkflow};${ANY_SCHEDULE_ID}`);
  const nullValue = runsWhere(t, `${inWorkflow};scheduleId==null`);
  const later = runsWhere(t, `${inWorkflow};${ofSchedule(ctx.scheduleId)};updatedAt>=${futureInstant()}`);

  check(manual, {
    'scheduleId=isnull=true is accepted (200)': (a) => a.status === 200,
    'runs without a schedule include the run started directly': (a) => idsOf(a.content).includes(ctx.directRunId),
    'runs without a schedule do not include the scheduled run': (a) => !idsOf(a.content).includes(ctx.scheduledRunId),
    'every run without a schedule has no scheduleId': (a) => a.content.every(hasNoSchedule),
  });
  check(ofOne, {
    'scheduleId=="<id>" (quoted) is accepted (200)': (a) => a.status === 200,
    'the quoted schedule filter selects the scheduled run and no direct run': (a) =>
      idsOf(a.content).includes(ctx.scheduledRunId) && !idsOf(a.content).includes(ctx.directRunId),
    'every run of the quoted schedule filter carries that scheduleId': (a) =>
      a.content.every((r) => r.scheduleId === ctx.scheduleId),
  });
  check(ofOneUnquoted, {
    'the unquoted schedule filter selects the same runs as the quoted one': (a) =>
      a.status === 200 && JSON.stringify(idsOf(a.content)) === JSON.stringify(idsOf(ofOne.content)),
  });
  check(scheduled, {
    'scheduleId=isnotnull=true is accepted (200)': (a) => a.status === 200,
    'scheduled runs include the scheduled run and not the direct run': (a) =>
      idsOf(a.content).includes(ctx.scheduledRunId) && !idsOf(a.content).includes(ctx.directRunId),
    'every scheduled run has a scheduleId': (a) => a.content.every((r) => !hasNoSchedule(r)),
  });
  check(nullValue, { 'scheduleId==null is a 400 (null is not a UUID)': (a) => a.status === 400 });
  check(later, {
    'a group filter plus a future updatedAt clause is accepted and selects nothing': (a) =>
      a.status === 200 && a.content.length === 0,
  });
}

/**
 * Pages through a group: with one run per page, the schedule's runs span two pages holding different runs that all
 * carry the schedule's id, and the runs without a schedule never contain a scheduled run on any page.
 * Triggers the schedule a second time, which needs a different second than the first trigger.
 */
function checkGroupPaging(t, ctx) {
  const inWorkflow = ofWorkflow(ctx.path);
  const ofOneSchedule = `${inWorkflow};${ofSchedule(ctx.scheduleId)}`;
  // Trigger again and wait until both runs of the schedule are listed
  waitBeforeNextTrigger(ctx.firstTriggerAt);
  check(t.post(cfg.apiServer, `${S}/${ctx.scheduleId}/trigger`, null), { 'a second trigger is 204': (r) => r.status === 204 });
  waitForRuns(t, ofOneSchedule, 2);

  // One run per page: two pages, different runs, both linked to the schedule
  const first = runsWhere(t, ofOneSchedule, 1, 0);
  const second = runsWhere(t, ofOneSchedule, 1, 1);
  const bothPagesFilled = first.content.length === 1 && second.content.length === 1;
  check(first, {
    'with one run per page the schedule\'s runs span two pages': (a) => a.page.totalPages === 2,
    'each page holds one run that carries the schedule\'s id': () =>
      bothPagesFilled && first.content[0].scheduleId === ctx.scheduleId && second.content[0].scheduleId === ctx.scheduleId,
    'the second page holds a different run than the first': () =>
      bothPagesFilled && first.content[0].workflowId !== second.content[0].workflowId,
  });

  // Every page of the runs without a schedule holds only runs without a schedule
  const manualFilter = `${inWorkflow};${NULL_SCHEDULE_ID}`;
  const manualFirst = runsWhere(t, manualFilter, 1, 0);
  const manualPages = Math.min(manualFirst.page.totalPages || 1, 5);
  let onlyManual = manualFirst.status === 200;
  for (let page = 0; page < manualPages && onlyManual; page++) {
    const answer = page === 0 ? manualFirst : runsWhere(t, manualFilter, 1, page);
    onlyManual = answer.status === 200 && answer.content.every(hasNoSchedule);
  }
  check(onlyManual, { 'every page of the runs without a schedule holds only runs without a schedule': (ok) => ok });
}

/**
 * A schedule whose name equals its workflow's name (what the KNIME scheduler sends) still gets its own group: its
 * runs carry its scheduleId and are found by it, not among the runs without a schedule.
 */
function checkNameEqualsWorkflowSchedule(t, d, created) {
  // Create the schedule with the workflow's own name as its name
  const model = workflowModel(d.runId, d.owner, 2);
  const body = { name: model.name, cronExpression: NEVER, continuumWorkflowModel: model };
  const res = t.post(cfg.apiServer, S, body, { endpoint: 'sched_create' });
  const schedule = safeJson(res.body) || {};
  if (schedule.scheduleId) {
    created.push(schedule.scheduleId);
  }
  check(res, { 'a schedule named like its workflow is created (201)': (r) => r.status === 201 && !!schedule.scheduleId });
  if (!schedule.scheduleId) {
    return;
  }

  // Trigger it and read its run back through the group filters
  const triggerResponse = t.post(cfg.apiServer, `${S}/${schedule.scheduleId}/trigger`, null);
  check(triggerResponse, { 'trigger of the schedule named like its workflow is 204': (r) => r.status === 204 });
  const inWorkflow = ofWorkflow(model.name);
  const ofThisSchedule = waitForRuns(t, `${inWorkflow};${ofSchedule(schedule.scheduleId)}`, 1);
  const withoutSchedule = runsWhere(t, `${inWorkflow};${NULL_SCHEDULE_ID}`);
  const run = ofThisSchedule.content[0];
  check(ofThisSchedule, {
    'the run of a schedule named like its workflow is found by its scheduleId': (a) =>
      a.content.length === 1 && !!run && run.scheduleId === schedule.scheduleId,
    'that run\'s workflowUri is the workflow path': () => !!run && run.workflowUri === model.name,
  });
  check(withoutSchedule, {
    'that run is not among the runs without a schedule': (a) =>
      a.status === 200 && !!run && !idsOf(a.content).includes(run.workflowId),
  });
}

/**
 * Deleting a schedule clears the link on its runs, so they fall into the runs without a schedule and no run is
 * selected by the deleted schedule's id any more.
 */
function checkRunsOfDeletedSchedule(t, ctx) {
  const inWorkflow = ofWorkflow(ctx.path);
  const withoutSchedule = runsWhere(t, `${inWorkflow};${NULL_SCHEDULE_ID}`);
  const ofDeleted = runsWhere(t, `${inWorkflow};${ofSchedule(ctx.scheduleId)}`);
  const scheduled = runsWhere(t, `${inWorkflow};${ANY_SCHEDULE_ID}`);
  check(withoutSchedule, {
    'after the schedule is deleted its earlier run has no scheduleId': (a) =>
      a.status === 200 && a.content.some((r) => r.workflowId === ctx.scheduledRunId && hasNoSchedule(r)),
    'the runs without a schedule still include the run started directly': (a) => idsOf(a.content).includes(ctx.directRunId),
  });
  check(ofDeleted, { 'no run is selected by a deleted schedule\'s id': (a) => a.status === 200 && a.content.length === 0 });
  check(scheduled, {
    'the deleted schedule\'s runs are no longer among the scheduled runs': (a) =>
      a.status === 200 && !idsOf(a.content).includes(ctx.scheduledRunId),
  });
}

export function setup() {
  const runId = cfg.runId || newRunId();
  const [owner, other] = tenantIds(runId, ['sched', 'sched-other']);
  const missing = missingNodes(tenant(owner), FIXTURE_NODES);
  if (missing.length > 0) {
    fail(`feature-base worker is not serving: ${missing.join(', ')}`);
  }
  return { runId, owner, other };
}

export default function (d) {
  const t = tenant(d.owner);
  const o = tenant(d.other);
  const A = cfg.apiServer;
  const name = `sched-${d.runId}`;
  const created = [];

  // The schedule's workflow is a real workflow path; the schedule's own name is a plain label.
  const model = workflowModel(d.runId, d.owner, 1);
  const path = model.name;

  const create = (overrides = {}, as = t) =>
    as.post(A, S, { name, cronExpression: NEVER, continuumWorkflowModel: model, ...overrides }, { endpoint: 'sched_create' });

  try {
    // --- create
    const res = create();
    const sch = safeJson(res.body) || {};
    if (sch.scheduleId) {
      created.push(sch.scheduleId);
    }
    check(res, {
      'create is 201': (r) => r.status === 201,
      'the schedule has an id, its name and the caller as owner': () => !!sch.scheduleId && sch.name === name && sch.ownedBy === d.owner,
      'the schedule echoes the cron expression and starts unpaused': () => sch.cronExpression === NEVER && sch.paused === false,
      'the schedule lists its upcoming runs': () => Array.isArray(sch.nextRunTimes) && sch.nextRunTimes.length > 0,
      'the schedule embeds the workflow model': () => !!(sch.continuumWorkflowModel && sch.continuumWorkflowModel.nodes),
    });
    if (!sch.scheduleId) {
      fail('could not create a schedule; the remaining checks need one');
    }
    const id = sch.scheduleId;
    checkStoredAsSent(sch, name, path);

    // --- create: validation
    check(create({ cronExpression: 'not a cron' }), { 'a malformed cron expression is 400': (r) => r.status === 400 });
    check(t.post(A, S, { nope: 1 }), { 'a body missing required fields is 400': (r) => r.status === 400 });

    // --- read
    check(t.get(A, `${S}/${id}`), {
      'get by id is 200 and returns the schedule': (r) => r.status === 200 && (safeJson(r.body) || {}).scheduleId === id,
    });
    check(t.get(A, `${S}/00000000-0000-0000-0000-000000000000`), { 'get of an unknown id is 404': (r) => r.status === 404 });
    check(t.get(A, `${S}/not-a-uuid`), { 'get of a non-UUID id is 400': (r) => r.status === 400 });

    // --- list, and by name
    const all = safeJson(t.get(A, S).body) || [];
    check(all, { 'list contains the schedule': (l) => Array.isArray(l) && l.some((s) => s.scheduleId === id) });
    const byName = safeJson(t.get(A, `${S}?name=${encodeURIComponent(name)}`).body) || [];
    check(byName, { 'list by name finds the schedule': (l) => l.some((s) => s.scheduleId === id) });
    const noName = safeJson(t.get(A, `${S}?name=no-such-name-${d.runId}`).body) || [];
    check(noName, { 'list by a name that does not match is empty': (l) => Array.isArray(l) && l.length === 0 });

    // --- pause / unpause: the paused flag changes, and repeating either is accepted
    check(t.post(A, `${S}/${id}/pause?note=system-test`, null), { 'pause is 204': (r) => r.status === 204 });
    check(safeJson(t.get(A, `${S}/${id}`).body) || {}, { 'a paused schedule reports paused=true': (s) => s.paused === true });
    check(t.post(A, `${S}/${id}/pause`, null), { 'pausing again is 204': (r) => r.status === 204 });
    check(t.post(A, `${S}/${id}/unpause`, null), { 'unpause is 204': (r) => r.status === 204 });
    check(safeJson(t.get(A, `${S}/${id}`).body) || {}, { 'an unpaused schedule reports paused=false': (s) => s.paused === false });
    check(t.post(A, `${S}/${id}/unpause`, null), { 'unpausing again is 204': (r) => r.status === 204 });

    // --- trigger starts a run now, owned by the schedule's owner and linked to the schedule
    const firstTriggerAt = Date.now();
    check(t.post(A, `${S}/${id}/trigger`, null), { 'trigger is 204': (r) => r.status === 204 });
    let triggered;
    let scheduleGroups; // the run-group context, set once the schedule has produced a run
    for (let i = 0; i < 30 && !triggered; i++) {
      const runs = pageContent(safeJson(t.get(cfg.apiServer, `/api/v1/workflow-runs?filter=${encodeURIComponent(`scheduleId==${id}`)}`).body));
      triggered = runs[0];
      if (!triggered) {
        sleep(1);
      }
    }
    check(triggered, {
      'a triggered schedule produces a run linked to it': (r) => !!r && r.scheduleId === id,
      'the triggered run is owned by the schedule\'s owner': (r) => !!r && r.ownedBy === d.owner,
    });
    checkScheduledRunIdentity(triggered, path, id);

    // --- the triggered run finishes, and its outputs are stored and read by its workflow id
    if (triggered) {
      const scheduledId = triggered.workflowId;
      console.log(`scheduled run workflowId=${scheduledId} (contains ':': ${String(scheduledId).indexOf(':') >= 0})`);
      const record = waitForRecord(t, scheduledId, (r) => isTerminal(r.status) && outputsOf(r).length > 0, cfg.workflowTimeoutSec);
      const references = storedReferencesOf(record);
      const output = outputsOf(record)[0];
      check(record, {
        'the triggered run finishes (FINISHED)': (r) => !!r && r.status === 'FINISHED',
        'the triggered run\'s stored outputs start with {remote}<its workflowId>/': () =>
          references.length > 0 && references.every((ref) => storedUnder(ref, scheduledId)),
      });
      if (output) {
        const page = t.get(A, outputPath(scheduledId, output, 0, 5), { endpoint: 'sched_output' });
        check(page, {
          'the triggered run\'s node output is read by its workflowId (200)': (r) => r.status === 200,
          'the triggered run\'s node output has rows': (r) => ((safeJson(r.body) || {}).totalElements || 0) > 0,
        });
        check(o.get(A, outputPath(scheduledId, output, 0, 5), { endpoint: 'sched_output_other' }), {
          'other tenant gets 404 for the triggered run\'s node output': (r) => r.status === 404,
        });
      } else {
        check(null, { 'the triggered run\'s node output is read by its workflowId (200)': () => false });
      }
    }

    // --- run groups: the filters that split one workflow's runs into schedules, scheduled runs and direct runs
    if (triggered) {
      const ctx = { path, scheduleId: id, scheduledRunId: triggered.workflowId, directRunId: startDirectRun(t, model), firstTriggerAt };
      checkGroupFilters(t, ctx);
      checkGroupPaging(t, ctx);
      checkNameEqualsWorkflowSchedule(t, d, created);
      scheduleGroups = ctx;
    }

    // --- unknown ids: every action is 404, never a silent 204
    const ghost = '00000000-0000-0000-0000-000000000000';
    for (const [label, call] of [
      ['pause', () => t.post(A, `${S}/${ghost}/pause`, null)],
      ['unpause', () => t.post(A, `${S}/${ghost}/unpause`, null)],
      ['trigger', () => t.post(A, `${S}/${ghost}/trigger`, null)],
      ['delete', () => t.del(A, `${S}/${ghost}`)],
    ]) {
      check(call(), { [`${label} of an unknown schedule is 404`]: (r) => r.status === 404 });
    }

    // --- another tenant: invisible, and cannot change it
    check(o.get(A, `${S}/${id}`), { 'other tenant gets 404 for the schedule': (r) => r.status === 404 });
    check(o.post(A, `${S}/${id}/pause`, null), { 'other tenant cannot pause it': (r) => r.status === 404 });
    check(o.post(A, `${S}/${id}/trigger`, null), { 'other tenant cannot trigger it': (r) => r.status === 404 });
    check(o.del(A, `${S}/${id}`), { 'other tenant cannot delete it': (r) => r.status === 404 });
    check(safeJson(o.get(A, S).body) || [], { 'other tenant\'s list is empty': (l) => Array.isArray(l) && l.length === 0 });
    check(safeJson(o.get(A, `${S}?name=${encodeURIComponent(name)}`).body) || [], {
      'other tenant\'s list by name finds nothing': (l) => Array.isArray(l) && l.length === 0,
    });
    check(t.get(A, `${S}/${id}`), { 'the schedule survived the other tenant\'s attempts': (r) => r.status === 200 });

    // --- delete
    check(t.del(A, `${S}/${id}`), { 'delete is 204': (r) => r.status === 204 });
    check(t.get(A, `${S}/${id}`), { 'a deleted schedule is 404': (r) => r.status === 404 });
    check(t.del(A, `${S}/${id}`), { 'deleting it again is 404': (r) => r.status === 404 });
    created.splice(created.indexOf(id), 1);
    if (scheduleGroups) {
      checkRunsOfDeletedSchedule(t, scheduleGroups);
    }
  } finally {
    // Whatever failed above, leave no schedule behind.
    for (const id of created) {
      t.del(A, `${S}/${id}`);
    }
  }
}
