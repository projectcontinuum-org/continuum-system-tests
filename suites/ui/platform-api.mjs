// Platform calls the schedule browser suite makes directly (not through the workbench): start runs, create, trigger and
// delete schedules, read them back. The workbench sends no x-continuum-user-id, so everything here is the `anonymous`
// tenant too, which is what the workbench's own calls see. Not a suite itself.
import fs from 'node:fs';
import path from 'node:path';
import { WORKFLOW_SUPPORTED_VERSION_MAX, isTerminal } from '../../lib/util.js';
import { API, sleep, waitFor } from './lib.mjs';

const FIXTURE = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../fixtures/workflows/anomaly-detector.json');
const fixture = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));

/** A schedule fires at most once a year at 00:00 on 1 January, so nothing runs unless a test triggers it. */
export const NEVER_FIRES_CRON = '0 0 1 1 *';
/** Scheduled run ids are `<scheduleId>-<RFC 3339 time, seconds>`: two triggers of one schedule inside one second collide. */
const TRIGGER_GAP_MS = 2200;

export async function api(method, p, body) {
  const r = await fetch(API + p, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json; try { json = JSON.parse(text); } catch { json = undefined; }
  return { status: r.status, json, text };
}

/** The anomaly-detector fixture as a workflow named `workflowPath`. */
export const workflowModel = (workflowPath) => ({ ...JSON.parse(JSON.stringify(fixture)), version: WORKFLOW_SUPPORTED_VERSION_MAX, name: workflowPath });

/** Start a run of the workflow directly (a run without a schedule). */
export async function startRun(workflowPath) {
  const r = await api('POST', '/api/v1/workflow', workflowModel(workflowPath));
  if (r.status !== 200 || !r.json?.workflowId) throw new Error(`start ${workflowPath}: ${r.status} ${r.text.slice(0, 200)}`);
  return r.json.workflowId;
}

/** Poll the run record until the run has ended (any final status); returns the record, or throws after `timeoutMs`. */
export async function waitRunEnded(workflowId, timeoutMs = 120000) {
  let last;
  const ended = await waitFor(async () => {
    last = (await api('GET', `/api/v1/workflow-runs/${encodeURIComponent(workflowId)}`)).json;
    return isTerminal(last?.status);
  }, timeoutMs, 1500);
  if (!ended) throw new Error(`run ${workflowId} did not end: ${last?.status}`);
  return last;
}

/** All of the tenant's schedules, as the platform returns them. */
export async function listSchedules() {
  const r = await api('GET', '/api/v1/workflow/schedule');
  if (r.status !== 200 || !Array.isArray(r.json)) throw new Error(`list schedules: ${r.status} ${r.text.slice(0, 200)}`);
  return r.json;
}

/** Number of runs the schedule has started, by the same filter the workbench's tree sends. */
export async function scheduledRunCount(scheduleId) {
  const filter = encodeURIComponent(`scheduleId=="${scheduleId}"`);
  const r = await api('GET', `/api/v1/workflow-runs?filter=${filter}&size=1`);
  if (r.status !== 200) throw new Error(`list runs of ${scheduleId}: ${r.status} ${r.text.slice(0, 200)}`);
  return r.json?.page?.totalElements ?? r.json?.content?.length ?? 0;
}

/**
 * Creates schedules for a scenario and deletes every one of them again (call `cleanup` in a finally).
 * `workflowPath` becomes the snapshot's name, which is the `workflowUri` of the schedule's runs.
 */
export function scheduleFixtures() {
  const created = [];

  async function create({ name, workflowPath }) {
    const r = await api('POST', '/api/v1/workflow/schedule', { name, cronExpression: NEVER_FIRES_CRON, continuumWorkflowModel: workflowModel(workflowPath) });
    const scheduleId = r.json?.scheduleId;
    if (r.status !== 201 || !scheduleId) throw new Error(`create schedule ${name}: ${r.status} ${r.text.slice(0, 200)}`);
    created.push(scheduleId);
    return scheduleId;
  }

  /** Trigger the schedule `times` times, waiting for each run to be recorded and keeping the triggers apart. */
  async function trigger(scheduleId, times = 1) {
    for (let i = 0; i < times; i++) {
      const before = await scheduledRunCount(scheduleId);
      const r = await api('POST', `/api/v1/workflow/schedule/${scheduleId}/trigger`);
      if (r.status !== 204) throw new Error(`trigger ${scheduleId}: ${r.status} ${r.text.slice(0, 200)}`);
      const seen = await waitFor(async () => (await scheduledRunCount(scheduleId)) > before, 40000, 1000);
      if (!seen) throw new Error(`schedule ${scheduleId} recorded no run after trigger ${i + 1}`);
      await sleep(TRIGGER_GAP_MS);
    }
  }

  async function cleanup() {
    for (const id of created.splice(0)) {
      const r = await api('DELETE', `/api/v1/workflow/schedule/${id}`);
      if (r.status !== 204 && r.status !== 404) console.warn(`could not delete schedule ${id}: ${r.status}`);
    }
  }

  /** Delete one schedule now (the scenario checks what happens to its runs); cleanup then skips it. */
  async function remove(scheduleId) {
    const r = await api('DELETE', `/api/v1/workflow/schedule/${scheduleId}`);
    if (r.status !== 204) throw new Error(`delete schedule ${scheduleId}: ${r.status}`);
    created.splice(created.indexOf(scheduleId), 1);
  }

  return { create, trigger, cleanup, remove };
}
