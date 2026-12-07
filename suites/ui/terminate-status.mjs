// Browser scenarios: after Terminate the run viewer shows the status the platform reports, not one it assumed.
//
// Run (compose workbench built WITH the change serving; stack from `make up`; see the README, "Browser (UI) suites"):
//   WORKBENCH_URL=http://127.0.0.1:3002 PASSTHROUGH=1 SHOT_DIR=/abs/path/to/screenshots \
//     PUPPETEER_PATH=/abs/path/to/node_modules/puppeteer node suites/ui/terminate-status.mjs
// Env: see lib.mjs. ONLY=<comma list of live,stuck,stuck-readback,stuck-cancel,grace,again,refused-second,refused,closed,unreported>; an unknown
// name exits 1.
// About 12 minutes. Everything runs as the `anonymous` tenant (the workbench sends no x-continuum-user-id); runs cannot be deleted, so the
// test runs stay in the tenant under the temporary workspace's file names. Every run is ended (terminated through the API when the scenario
// did not) in a finally: a stuck run would keep holding the orchestrator's condition-evaluation threads for every tenant.
//
// How the status is read: the viewer's toolbar (top right of the canvas) has no text, only an icon: a spinner for RUNNING, a power icon for
// TERMINATED, ... `statusOfViewer` maps the icon to a status name; the Terminate / Cancel buttons are shown only while the run has no final
// status. A MutationObserver in the page records every toast, and a 50 ms sampler records every change of the toolbar status with a time
// stamp, so the times below are measured from the click on the confirm dialog's OK.
//
// "noLive": the test browser makes the WebSocket to /mqtt fail, so the viewer receives no live update at all and can only follow the run
// record through its read-back (GET /workflow-runs/<id> every 2 s, at most 30 s). Without it the platform's own live update reaches the viewer.
//
// Scenarios:
//   live         a healthy loop of 200 iterations (about 45 s) is terminated while it iterates. The info toast says "Termination requested.",
//                no warning toast shows, the toolbar becomes Terminated within 10 s and the run record says TERMINATED.
//   stuck        a run that starves itself (5 parallel loops with a slow condition, see lib/loopscenarios.js) is stuck when it is terminated.
//                The read-back polls while the api-server stops the run 5 s after the click; the platform's live update then makes the toolbar
//                Terminated (about 5 s) and the reads end without another request.
//   stuck-readback the same without the live channel: only the read-back can show the final status, so the toolbar reaches Terminated about
//                5 s + one 2 s poll after the click, in step with the read that returns TERMINATED, and the reads stop.
//   stuck-cancel the same without the live channel, but Cancel (confirmed) is pressed 1-2 s after Terminate: the Cancel does not end the
//                read-back, the toolbar still ends Terminated, no warning toast shows, the record says TERMINATED (not CANCELLED).
//   grace        a short loop is terminated near its natural end (a healthy run cannot be made to end by itself inside the 5 s window: its own
//                signal handler stops it at once). Whatever the platform records, the toolbar shows exactly that (expected TERMINATED);
//                inconclusive (not a failure) when the run had already ended before Terminate was accepted.
//   again        a second Terminate is confirmed after the platform ended a stuck run but before the toolbar noticed (no live channel): the
//                platform answers 204 (accepted again) or 404 (the Temporal workflow is already closed; which one depends on the timing,
//                both were seen), the error toast then says "Failed to terminate workflow: 404" (prefix once), and the toolbar ends Terminated.
//   refused-second a second Terminate the platform refuses with 404 (answered by the test browser, lib.mjs `failTerminate`) while the first
//                read-back runs: error toast, toolbar unchanged, the first read-back goes on and ends Terminated.
//   refused      the real 404: Terminate of a run that FINISHED while the viewer (no live channel) still offered it: error toast, no read-back,
//                no warning toast, the view stays intact, the record stays FINISHED.
//   closed       the viewer tab is closed while the read-back runs: no further GET /workflow-runs/<id> afterwards, no toast.
//   unreported   the run record cannot be read for the whole 30 s (the test browser answers those GETs with 503; no live channel): one warning
//                toast, the toolbar is not changed. Takes about 1 minute.
import fs from 'node:fs';
import path from 'node:path';
import { nodeTemplates, nodeState } from '../../lib/loopmodel.js';
import { cheapLimitLoop, selfStarvingLoops } from '../../lib/loopscenarios.js';
import { isTerminal } from '../../lib/util.js';
import { flags, launch, record, shot, sleep, makeWorkspace, removeWorkspace, openWorkflow, runScenarios, finishSuite, waitFor } from './lib.mjs';
import { api } from './platform-api.mjs';

const runId = Date.now().toString(36);
const ws = makeWorkspace(runId, 'terminate');
process.on('exit', () => { if (!process.env.KEEP) removeWorkspace(ws); });
const FIXTURE = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../fixtures/workflows/anomaly-detector.json');
const templates = nodeTemplates(JSON.parse(fs.readFileSync(FIXTURE, 'utf8')));
const LOOP_NODE_MODEL = 'org.projectcontinuum.core.builtin.Loop';
const runPath = (id) => `/api/v1/workflow-runs/${encodeURIComponent(id)}`;

/** Interval and timeout of the viewer's read-back after an accepted Terminate (WorkflowViewerWidget), and the api-server's grace period. */
const POLL_INTERVAL_MS = 2000;
const POLL_TIMEOUT_MS = 30000;
const GRACE_MS = 5000;

/** What a browser whose live channel is blocked on purpose (`noLive`) logs. */
const NO_LIVE_ERROR = /^(console|pageerror) .*live-channel-blocked/;
const WARNING_TOAST = /has not reported the final status/i;
const rel = (t, from) => (t == null || from == null ? 'n/a' : `${((t - from) / 1000).toFixed(1)}s`);

// ------------------------------------------------------------------------------------------------ platform (as `anonymous`)
let registeredLoop;
async function loopDescriptor() {
  if (registeredLoop) return registeredLoop;
  const r = await api('GET', `/api/v1/node-explorer/search?query=${LOOP_NODE_MODEL}`);
  registeredLoop = (r.json ?? []).flatMap((c) => c.children ?? []).find((c) => c.id === LOOP_NODE_MODEL)?.nodeInfo;
  if (!registeredLoop) throw new Error('the built-in Loop is not registered in the node explorer (is the orchestration service up?)');
  return registeredLoop;
}
const base = async (label) => ({ runId, tenant: 'anonymous', label, templates, registeredLoop: await loopDescriptor() });
const recordOf = async (workflowId) => (await api('GET', runPath(workflowId))).json;

/** Runs this process started, so a finally can end whatever a scenario left behind. */
const started = new Set();
async function endRun(workflowId) {
  if (!workflowId) return;
  const rec = await recordOf(workflowId);
  if (rec && isTerminal(rec.status)) return;
  const r = await api('POST', `/api/v1/workflow/${encodeURIComponent(workflowId)}/terminate?reason=system-test-cleanup`);
  if (r.status !== 204 && r.status !== 404) console.warn(`could not terminate ${workflowId}: ${r.status}`);
}

// ------------------------------------------------------------------------------------------------ browser side
/**
 * Install in the page: `window.__probe.toasts` (every notification, once, with its first-seen time) and `window.__probe.status`
 * (every change of the viewer toolbar: status icon and whether the Terminate / Cancel buttons are shown).
 */
const installProbe = (page) => page.evaluate(() => {
  const probe = window.__probe = { toasts: [], status: [] };
  const seen = new WeakSet();
  // Theia shows a notification in the toast stack and in the notification centre list at once: one toast is counted once.
  const scan = () => {
    for (const e of document.querySelectorAll('.theia-notification-list-item')) {
      if (seen.has(e)) continue;
      seen.add(e);
      const text = e.innerText.replace(/\s+/g, ' ').trim();
      const key = text.replace(/\s+/g, '');
      const now = Date.now();
      if (probe.toasts.some((t) => t.key === key && now - t.t < 1500)) continue;
      probe.toasts.push({ t: now, key, text });
    }
  };
  new MutationObserver(scan).observe(document.body, { childList: true, subtree: true });
  const statusOfViewer = () => {
    const viewer = [...document.querySelectorAll('[id^="continuum-workflow-viewer:widget"]')].pop();
    const panel = viewer?.querySelector('.react-flow__panel.top.right');
    if (!panel) return { status: null, buttons: [] };
    const icon = (name) => !!panel.querySelector(`svg[data-testid="${name}"]`);
    const spinner = panel.querySelector('.MuiCircularProgress-indeterminate');
    let status = 'UNKNOWN';
    if (icon('PowerSettingsNewIcon')) status = 'TERMINATED';
    else if (icon('CancelIcon')) status = 'CANCELLED';
    else if (icon('ChecklistRtlSharpIcon')) status = 'FINISHED';
    else if (icon('ClearSharpIcon')) status = 'FAILED';
    else if (icon('HourglassTopSharpIcon')) status = 'PENDING';
    else if (icon('LockClockIcon')) status = 'NONE';
    else if (spinner) status = spinner.classList.contains('MuiCircularProgress-colorWarning') ? 'TERMINATING_OR_CANCELLING' : 'RUNNING';
    const buttons = [...viewer.querySelectorAll('.react-flow__panel.bottom.center button')].map((b) => b.innerText.trim().toLowerCase());
    return { status, buttons };
  };
  let last = '';
  setInterval(() => {
    scan();
    const s = statusOfViewer();
    const key = s.status + '|' + s.buttons.join(',');
    if (key !== last) { last = key; probe.status.push({ t: Date.now(), ...s }); }
  }, 50);
});

const probeOf = (page) => page.evaluate(() => window.__probe);
const lastStatus = async (page) => (await probeOf(page)).status.at(-1) ?? { status: null, buttons: [] };

/** Click a button of the viewer's bottom toolbar by its label, with the real mouse. */
async function clickViewerButton(page, label) {
  const at = await page.evaluate((l) => {
    const viewer = [...document.querySelectorAll('[id^="continuum-workflow-viewer:widget"]')].pop();
    const b = [...(viewer?.querySelectorAll('.react-flow__panel.bottom.center button') ?? [])].find((x) => x.innerText.trim().toLowerCase() === l.toLowerCase());
    const r = b?.getBoundingClientRect();
    return r && { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  }, label);
  if (!at) throw new Error(`the viewer toolbar has no "${label}" button`);
  await page.mouse.click(at.x, at.y);
}

/** Wait for Theia's confirm dialog; returns a function that presses its OK and gives the time of the press. */
async function confirmDialog(page, title) {
  await page.waitForFunction((t) => [...document.querySelectorAll('.theia-dialog-shell, .p-Widget.dialogOverlay, .dialogBlock')].some((d) => d.getBoundingClientRect().width > 0 && d.innerText.includes(t)), { timeout: 10000 }, title);
  return async () => {
    const at = await page.evaluate(() => {
      const b = [...document.querySelectorAll('button')].filter((x) => /^\s*OK\s*$/.test(x.innerText) && x.getBoundingClientRect().width > 0).pop();
      const r = b?.getBoundingClientRect();
      return r && { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    });
    if (!at) throw new Error(`no OK button in the "${title}" dialog`);
    const t = Date.now();
    await page.mouse.click(at.x, at.y);
    return t;
  };
}

/** Network of the page about one run: every GET of its record, and its terminate / cancel calls, with request time and status. */
function watchNetwork(page, workflowId) {
  const net = [];
  const id = encodeURIComponent(workflowId);
  const classify = (method, p) => {
    if (method === 'GET' && p.endsWith(`/workflow-runs/${id}`)) return 'read';
    if (method === 'POST' && p.endsWith(`/workflow/${id}/terminate`)) return 'terminate';
    if (method === 'POST' && p.endsWith(`/workflow/${id}/cancel`)) return 'cancel';
    return null;
  };
  const byRequest = new Map();
  page.on('request', (req) => {
    const kind = classify(req.method(), new URL(req.url()).pathname);
    if (!kind) return;
    const entry = { t: Date.now(), kind, status: null, recorded: null };
    byRequest.set(req, entry);
    net.push(entry);
  });
  page.on('response', async (res) => {
    const entry = byRequest.get(res.request());
    if (!entry) return;
    entry.status = res.status();
    if (entry.kind === 'read' && res.status() === 200) entry.recorded = (await res.json().catch(() => ({})))?.status ?? null;
  });
  return net;
}

/**
 * Write the workflow into the temporary workspace, open it, press RUN and open the viewer from the notification.
 * Returns the session: page, browser, workflowId, network log, and the probe helpers.
 */
async function startInViewer(name, model, { allow = [], noLive = false } = {}) {
  fs.writeFileSync(path.join(ws, `${name}.cwf`), JSON.stringify(model));
  const { browser, page } = await launch({ allow: noLive ? [...allow, NO_LIVE_ERROR] : allow });
  try {
    // noLive: the live channel is down (a WebSocket to /mqtt cannot connect), so the viewer can only follow the run record.
    if (noLive) {
      await page.evaluateOnNewDocument(() => {
        const Native = window.WebSocket;
        window.WebSocket = class extends Native {
          constructor(url, protocols) { super(/\/mqtt(\?|$|\/)/.test(String(url)) ? 'ws://127.0.0.1:1/live-channel-blocked' : url, protocols); }
        };
      });
    }
    await openWorkflow(page, ws, `${name}.cwf`);
    await installProbe(page);
    const response = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname.endsWith('/api-server/api/v1/workflow'), { timeout: 30000 });
    await page.evaluate(() => [...document.querySelectorAll('button')].find((b) => /^\s*RUN/.test(b.innerText)).click());
    const workflowId = (await (await response).json()).workflowId;
    if (!workflowId) throw new Error('the start response has no workflowId');
    started.add(workflowId);
    const net = watchNetwork(page, workflowId);
    let opened = false;
    for (let i = 0; i < 80 && !opened; i++) {
      await sleep(250);
      opened = await page.evaluate(() => {
        const b = [...document.querySelectorAll('.theia-notification-list-item button')].find((x) => /Open Viewer/.test(x.innerText));
        if (b) b.click();
        return !!b;
      });
    }
    if (!opened) throw new Error('no "Open Viewer" button appeared after RUN');
    await waitFor(async () => (await lastStatus(page)).status, 20000, 200);
    return { browser, page, workflowId, net };
  } catch (e) { await browser.close(); throw e; }
}

/** Wait until the platform record of the run shows a loop iteration (healthy loop) or `ms` have passed since `since`. */
const waitIterating = (workflowId) => waitFor(async () => /^Iteration ([3-9]|\d\d+) of /.test(nodeState(await recordOf(workflowId), 'L').message || ''), 60000, 500);

/** Terminate from the viewer: click Terminate, confirm. Returns the time of the confirm click. */
async function terminateFromViewer(page) {
  await clickViewerButton(page, 'Terminate');
  const ok = await confirmDialog(page, 'Terminate Workflow');
  return ok();
}

const toastTexts = async (page) => (await probeOf(page)).toasts.map((t) => t.text);
const hasToast = async (page, re) => (await toastTexts(page)).some((t) => re.test(t));
const reads = (net, after = 0) => net.filter((n) => n.kind === 'read' && n.t >= after);

/** First time (ms) at or after `from` that the toolbar showed `status`, or undefined. */
async function firstSeen(page, status, from) {
  return (await probeOf(page)).status.find((s) => s.status === status && s.t >= from)?.t;
}

/** Wait until the toolbar shows a final status (the Terminate button is gone) or `ms` pass; returns the last toolbar state. */
async function waitToolbarFinal(page, ms) {
  await waitFor(async () => (await lastStatus(page)).buttons.length === 0 && (await lastStatus(page)).status !== 'RUNNING', ms, 100);
  return lastStatus(page);
}

// ------------------------------------------------------------------------------------------------ scenarios
async function scenarioLive() {
  const s = await startInViewer('live', cheapLimitLoop(await base('live'), 200));
  const { page, workflowId, net } = s;
  try {
    const iterating = await waitIterating(workflowId);
    const before = await lastStatus(page);
    record('Terminate', 'live: the viewer shows the run as running, with Cancel and Terminate, before the click', iterating && before.status === 'RUNNING' && before.buttons.includes('terminate'), JSON.stringify(before));
    await shot(page, 'live-1-running');
    const click = await terminateFromViewer(page);
    const seenAt = await waitFor(() => firstSeen(page, 'TERMINATED', click), 20000, 100);
    await sleep(1500);
    await shot(page, 'live-2-terminated');
    const toasts = await toastTexts(page);
    const after = await lastStatus(page);
    const rec = await recordOf(workflowId);
    record('Terminate', 'live: the info toast reads "Termination requested."', toasts.some((t) => /Termination requested\./.test(t)), JSON.stringify(toasts));
    record('Terminate', 'live: no toast claims "Workflow terminated." and no warning toast shows', !toasts.some((t) => /Workflow terminated/i.test(t) || WARNING_TOAST.test(t)), JSON.stringify(toasts));
    record('Terminate', `live: the toolbar becomes Terminated within 10 s of the click (took ${rel(seenAt, click)}), the Terminate and Cancel buttons are gone`,
      !!seenAt && seenAt - click <= 10000 && after.status === 'TERMINATED' && after.buttons.length === 0, JSON.stringify(after));
    record('Terminate', 'live: the run record says TERMINATED', rec?.status === 'TERMINATED', rec?.status);
    console.log(`INFO live: toolbar Terminated ${rel(seenAt, click)} after the click; record reads after the click: ${JSON.stringify(reads(net, click).map((n) => [rel(n.t, click), n.status, n.recorded]))}`);
  } finally { await s.browser.close(); await endRun(workflowId); }
}

/** A run that is stuck: RUNNING in the record and 6 s old (it keeps retrying its first check and publishes nothing). */
async function stuckSession(name, options = {}) {
  const s = await startInViewer(name, selfStarvingLoops(await base(name)), options);
  await sleep(6000);
  const rec = await recordOf(s.workflowId);
  const toolbar = await lastStatus(s.page);
  if (rec?.status !== 'RUNNING' || toolbar.status !== 'RUNNING') {
    record('Terminate', `${name}: the self-starving run is stuck (RUNNING in the record and in the viewer 6 s after the start)`, false, `record ${rec?.status}, toolbar ${JSON.stringify(toolbar)}`);
    throw new Error(`${name}: precondition failed, the run is not stuck`);
  }
  return s;
}

/**
 * Terminate a stuck run from the viewer. Without `noLive` the platform's own live update reaches the viewer when the run is stopped
 * (about 5 s after the click) and the read-back, which has been polling meanwhile, stops without reading again. With `noLive` the live
 * channel is down, so only the read-back can show the final status: it must read the record until the platform has recorded it.
 */
async function stuckTerminated(tag, noLive) {
  const s = await stuckSession(tag, { noLive });
  const { page, workflowId, net } = s;
  try {
    await shot(page, `${tag}-1-running`);
    const click = await terminateFromViewer(page);
    const seenAt = await waitFor(() => firstSeen(page, 'TERMINATED', click), 40000, 100);
    await sleep(POLL_INTERVAL_MS + 1500);
    await shot(page, `${tag}-2-terminated`);
    const toasts = await toastTexts(page);
    const after = await lastStatus(page);
    const readsAfter = reads(net, click);
    const rec = await recordOf(workflowId);
    const took = seenAt ? seenAt - click : NaN;
    const upper = GRACE_MS + (noLive ? POLL_INTERVAL_MS : 0) + 1500;
    record('Terminate', `${tag}: the info toast reads "Termination requested." and no warning toast shows`, toasts.some((t) => /Termination requested\./.test(t)) && !toasts.some((t) => WARNING_TOAST.test(t)), JSON.stringify(toasts));
    record('Terminate', `${tag}: the toolbar reaches Terminated ${noLive ? 'about 5 s + one 2 s poll' : 'about 5 s'} after the click (took ${rel(seenAt, click)}; wanted ${(GRACE_MS - 500) / 1000}-${upper / 1000} s)`,
      took >= GRACE_MS - 500 && took <= upper && after.status === 'TERMINATED' && after.buttons.length === 0, JSON.stringify(after));
    const gaps = readsAfter.slice(1).map((n, i) => n.t - readsAfter[i].t);
    const nonFinal = readsAfter.filter((n) => n.recorded !== 'TERMINATED');
    record('Terminate', `${tag}: the viewer read the run record every 2 s (GET /workflow-runs/<id>) while the run was being stopped`,
      nonFinal.length >= 3 && gaps.every((g) => g >= POLL_INTERVAL_MS - 400 && g <= POLL_INTERVAL_MS + 1500) && nonFinal.every((n) => n.recorded === 'RUNNING' || n.recorded === 'TERMINATING'),
      JSON.stringify(readsAfter.map((n) => [rel(n.t, click), n.status, n.recorded])));
    if (noLive) {
      record('Terminate', `${tag}: the toolbar followed the record: the last read returned TERMINATED, the toolbar changed right after it (${rel(seenAt, readsAfter.at(-1)?.t)}), and no read followed`,
        readsAfter.at(-1)?.recorded === 'TERMINATED' && seenAt - readsAfter.at(-1).t < 1000 && readsAfter.filter((n) => n.recorded === 'TERMINATED').length === 1, `${readsAfter.length} reads`);
    } else {
      record('Terminate', `${tag}: the reads ended when the live update made the status final (no read after the toolbar changed)`, reads(net, seenAt + 100).length === 0, `${readsAfter.length} reads`);
    }
    record('Terminate', `${tag}: the run record says TERMINATED`, rec?.status === 'TERMINATED', rec?.status);
    console.log(`INFO ${tag}: toolbar Terminated ${rel(seenAt, click)} after the click; reads ${JSON.stringify(readsAfter.map((n) => [rel(n.t, click), n.recorded]))}; toolbar changes ${JSON.stringify((await probeOf(page)).status.filter((x) => x.t >= click - 100).map((x) => [rel(x.t, click), x.status, x.buttons.join('+')]))}`);
  } finally { await s.browser.close(); await endRun(workflowId); }
}
const scenarioStuck = () => stuckTerminated('stuck', false);
const scenarioStuckReadback = () => stuckTerminated('stuck-readback', true);

async function scenarioStuckCancel() {
  const s = await stuckSession('stuckcancel', { allow: [/^http \d{3} POST \S+\/workflow\/[^/]+\/cancel/], noLive: true });
  const { page, workflowId, net } = s;
  try {
    const click = await terminateFromViewer(page);
    await sleep(1200);
    const cancelDialog = (async () => { await clickViewerButton(page, 'Cancel'); return confirmDialog(page, 'Cancel Workflow'); })();
    const ok = await cancelDialog;
    const cancelAt = await ok();
    await sleep(1000);
    await shot(page, 'stuckcancel-1-after-cancel');
    const seenAt = await waitFor(() => firstSeen(page, 'TERMINATED', click), 40000, 100);
    await sleep(POLL_INTERVAL_MS + 1000);
    await shot(page, 'stuckcancel-2-terminated');
    const toasts = await toastTexts(page);
    const after = await lastStatus(page);
    const cancelCall = net.find((n) => n.kind === 'cancel');
    const readsAfterCancel = reads(net, cancelAt);
    const rec = await recordOf(workflowId);
    record('Terminate', `stuck-cancel: Cancel was pressed ${rel(cancelAt, click)} after Terminate and answered by a toast (${JSON.stringify(toasts.filter((t) => /ancel/.test(t)))}; POST .../cancel -> ${cancelCall?.status})`,
      !!cancelCall && toasts.some((t) => /Cancellation requested\./.test(t) || /Failed to cancel workflow/.test(t)), JSON.stringify(toasts));
    record('Terminate', 'stuck-cancel: the read-back kept running after the Cancel (reads after the Cancel click) and no warning toast shows', readsAfterCancel.length >= 1 && !toasts.some((t) => WARNING_TOAST.test(t)), JSON.stringify(readsAfterCancel.map((n) => [rel(n.t, click), n.recorded])));
    record('Terminate', `stuck-cancel: the toolbar still ends Terminated (took ${rel(seenAt, click)} after Terminate)`, !!seenAt && after.status === 'TERMINATED' && after.buttons.length === 0, JSON.stringify(after));
    record('Terminate', 'stuck-cancel: the run record says TERMINATED (not CANCELLED)', rec?.status === 'TERMINATED', rec?.status);
  } finally { await s.browser.close(); await endRun(workflowId); }
}

async function scenarioGrace() {
  // About 4.5 iterations a second after a 2 s start-up: 28 iterations end after about 8 s; Terminate is pressed from iteration 20 on.
  const s = await startInViewer('grace', cheapLimitLoop(await base('grace'), 28));
  const { page, workflowId, net } = s;
  try {
    await waitFor(async () => /^Iteration (1[6-9]|2\d) of /.test(nodeState(await recordOf(workflowId), 'L').message || ''), 30000, 150);
    await clickViewerButton(page, 'Terminate').catch(() => {});
    const dialog = await confirmDialog(page, 'Terminate Workflow').catch(() => null);
    const before = (await recordOf(workflowId))?.status;
    const click = dialog ? await dialog() : null;
    await sleep(4000);
    await waitToolbarFinal(page, 40000);
    await sleep(1500);
    await shot(page, 'grace-1-final');
    const toasts = await toastTexts(page);
    const after = await lastStatus(page);
    const rec = await recordOf(workflowId);
    const terminateCall = net.find((n) => n.kind === 'terminate');
    const accepted = terminateCall?.status >= 200 && terminateCall.status < 300;
    console.log(`INFO grace: record before the confirm ${before}; POST terminate -> ${terminateCall?.status}; toolbar ${JSON.stringify(after)}; record ${rec?.status}; toasts ${JSON.stringify(toasts)}`);
    if (!accepted) {
      record('Terminate', `grace: INCONCLUSIVE, the run had already ended when Terminate was confirmed (record ${before}, POST -> ${terminateCall?.status}); the toolbar shows ${after.status} for the record's ${rec?.status}`, after.status === rec?.status, JSON.stringify(toasts));
      return;
    }
    record('Terminate', `grace: the toolbar shows the status the platform recorded (record ${rec?.status}, toolbar ${after.status}); the expectation for a terminated run is TERMINATED`, after.status === rec?.status && rec?.status === 'TERMINATED', JSON.stringify({ click, toasts }));
    record('Terminate', 'grace: no warning toast shows', !toasts.some((t) => WARNING_TOAST.test(t)), JSON.stringify(toasts));
  } finally { await s.browser.close(); await endRun(workflowId); }
}

async function scenarioAgain() {
  const s = await stuckSession('again', { allow: [/^http \d{3} POST \S+\/workflow\/[^/]+\/terminate/], noLive: true });
  const { page, workflowId, net } = s;
  try {
    const click = await terminateFromViewer(page);
    await sleep(1500);
    // Open the second dialog now (the buttons are still there), but confirm it only once the platform record is final.
    await clickViewerButton(page, 'Terminate');
    const ok = await confirmDialog(page, 'Terminate Workflow');
    const ended = await waitFor(async () => isTerminal((await recordOf(workflowId))?.status), 20000, 150);
    const second = await ok();
    const toolbarAtSecond = (await lastStatus(page)).status;
    await sleep(1500);
    await shot(page, 'again-1-after-second-terminate');
    const seenAt = await waitFor(() => firstSeen(page, 'TERMINATED', click), 40000, 100);
    await sleep(POLL_INTERVAL_MS + 1000);
    await shot(page, 'again-2-final');
    const calls = net.filter((n) => n.kind === 'terminate');
    const toasts = await toastTexts(page);
    const after = await lastStatus(page);
    const readsAfter = reads(net, click);
    console.log(`INFO again: terminate calls ${JSON.stringify(calls.map((n) => [rel(n.t, click), n.status]))}; toolbar when the second was confirmed ${toolbarAtSecond}; reads ${JSON.stringify(readsAfter.map((n) => [rel(n.t, click), n.recorded]))}`);
    record('Terminate', `again: the platform had ended the run (${ended}) when the second Terminate was confirmed ${rel(second, click)} after the first, with the toolbar still showing ${toolbarAtSecond}`, !!ended && toolbarAtSecond !== 'TERMINATED', JSON.stringify(calls.map((n) => n.status)));
    record('Terminate', `again: the second Terminate got an answer (${calls[1]?.status}) and a toast (${JSON.stringify(toasts.filter((t) => /erminat/.test(t)))})`,
      calls.length === 2 && calls[1].status != null && (calls[1].status >= 400 ? toasts.some((t) => /Failed to terminate workflow/.test(t)) : toasts.some((t) => /Termination requested\./.test(t))), JSON.stringify(toasts)); // Theia shows an identical open notification only once
    record('Terminate', `again: the view is intact and still ends Terminated (took ${rel(seenAt, click)} after the first Terminate), with no warning toast`, !!seenAt && after.status === 'TERMINATED' && after.buttons.length === 0 && !toasts.some((t) => WARNING_TOAST.test(t)), JSON.stringify(after));
    record('Terminate', 'again: a read-back (the second Terminate\'s, which replaces the first) read the final TERMINATED from the record and the toolbar followed', readsAfter.some((n) => n.recorded === 'TERMINATED') && readsAfter.at(-1)?.t >= second - 100, JSON.stringify(readsAfter.map((n) => [rel(n.t, click), n.recorded])));
  } finally { await s.browser.close(); await endRun(workflowId); }
}

/** A second Terminate the platform refuses with 404 (here: the test browser answers it, see lib.mjs `failTerminate`) while the first read-back runs. */
async function scenarioRefusedSecond() {
  const s = await stuckSession('refusedsecond', { allow: [/^http 404 POST \S+\/workflow\/[^/]+\/terminate/], noLive: true });
  const { page, workflowId, net } = s;
  try {
    const click = await terminateFromViewer(page);
    await sleep(1500);
    await clickViewerButton(page, 'Terminate');
    const ok = await confirmDialog(page, 'Terminate Workflow');
    flags.failTerminate = true;
    const second = await ok();
    await sleep(800);
    flags.failTerminate = false;
    const toolbarAfterSecond = await lastStatus(page);
    await shot(page, 'refusedsecond-1-error-toast');
    const seenAt = await waitFor(() => firstSeen(page, 'TERMINATED', click), 40000, 100);
    await sleep(POLL_INTERVAL_MS + 1000);
    await shot(page, 'refusedsecond-2-final');
    const calls = net.filter((n) => n.kind === 'terminate');
    const toasts = await toastTexts(page);
    const after = await lastStatus(page);
    const readsAfter = reads(net, click);
    record('Terminate', `refused-second: the second Terminate (${rel(second, click)} after the first) was refused with ${calls[1]?.status} and showed the error toast "Failed to terminate workflow"`, calls.length === 2 && calls[1].status === 404 && toasts.some((t) => /Failed to terminate workflow/.test(t)), JSON.stringify(toasts));
    record('Terminate', 'refused-second: the toolbar was not changed by the refusal (Terminate button still offered)', toolbarAfterSecond.buttons.includes('terminate') && toolbarAfterSecond.status === 'RUNNING', JSON.stringify(toolbarAfterSecond));
    record('Terminate', `refused-second: the first read-back kept polling and still brought the toolbar to Terminated (took ${rel(seenAt, click)}; the last read ${rel(readsAfter.at(-1)?.t, click)} returned ${readsAfter.at(-1)?.recorded})`,
      !!seenAt && after.status === 'TERMINATED' && readsAfter.at(-1)?.recorded === 'TERMINATED' && !toasts.some((t) => WARNING_TOAST.test(t)), JSON.stringify(readsAfter.map((n) => [rel(n.t, click), n.recorded])));
  } finally { flags.failTerminate = false; await s.browser.close(); await endRun(workflowId); }
}

/** The platform really refuses Terminate (404) for a run that has FINISHED; the viewer only does not know (its live channel is down). */
async function scenarioRefused() {
  const s = await startInViewer('refused', cheapLimitLoop(await base('refused'), 3), { allow: [/^http 404 POST \S+\/workflow\/[^/]+\/terminate/], noLive: true });
  const { page, workflowId, net } = s;
  try {
    const ended = await waitFor(async () => isTerminal((await recordOf(workflowId))?.status), 60000, 500);
    const recordBefore = (await recordOf(workflowId))?.status;
    const before = await lastStatus(page);
    record('Terminate', `refused: the run FINISHED (record ${recordBefore}) while the viewer, without its live channel, still offers Terminate`, !!ended && recordBefore === 'FINISHED' && before.buttons.includes('terminate'), JSON.stringify(before));
    const click = await terminateFromViewer(page);
    await sleep(1000);
    await shot(page, 'refused-1-error-toast');
    await sleep(POLL_INTERVAL_MS * 2 + 1000);
    const call = net.find((n) => n.kind === 'terminate');
    const toasts = await toastTexts(page);
    const after = await lastStatus(page);
    const viewerAlive = await page.evaluate(() => [...document.querySelectorAll('[id^="continuum-workflow-viewer:widget"] .react-flow__node')].length);
    record('Terminate', `refused: the platform answered the Terminate with ${call?.status} and the viewer shows the error toast, not "Termination requested."`, call?.status === 404 && toasts.some((t) => /Failed to terminate workflow/.test(t)) && !toasts.some((t) => /Termination requested\./.test(t)), JSON.stringify(toasts));
    record('Terminate', 'refused: the error toast says what failed once, "Failed to terminate workflow: 404 ..." with no doubled prefix', toasts.some((t) => /Failed to terminate workflow: 404/.test(t)) && toasts.every((t) => (t.match(/Failed to terminate workflow/g) ?? []).length <= 1), JSON.stringify(toasts));
    record('Terminate', 'refused: no read-back was started, no warning toast shows, the view is intact (nodes still drawn)', reads(net, click).length === 0 && !toasts.some((t) => WARNING_TOAST.test(t)) && viewerAlive >= 3, `reads ${reads(net, click).length}, nodes ${viewerAlive}, toolbar ${JSON.stringify(after)}`);
    record('Terminate', 'refused: the run record is unchanged (FINISHED)', (await recordOf(workflowId))?.status === 'FINISHED', '');
  } finally { await s.browser.close(); await endRun(workflowId); }
}

async function scenarioClosed() {
  const s = await stuckSession('closed');
  const { page, workflowId, net } = s;
  try {
    const click = await terminateFromViewer(page);
    await waitFor(() => reads(net, click).length >= 2, 10000, 100);
    const readsBefore = reads(net, click).length;
    // Close the viewer tab with its own close icon.
    const at = await page.evaluate(() => {
      const tab = document.querySelector('.lm-TabBar-tab[id^="shell-tab-continuum-workflow-viewer"]');
      const r = tab?.querySelector('.lm-TabBar-tabCloseIcon')?.getBoundingClientRect();
      return r && { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    });
    if (!at) throw new Error('no viewer tab with a close icon');
    const closedAt = Date.now();
    await page.mouse.click(at.x, at.y);
    await sleep(1000);
    const viewerGone = await page.evaluate(() => !document.querySelector('[id^="continuum-workflow-viewer:widget"]'));
    await shot(page, 'closed-1-after-close');
    await sleep(POLL_INTERVAL_MS * 3 + 2000);
    const late = reads(net, closedAt + 600);
    const toasts = await toastTexts(page);
    const rec = await recordOf(workflowId);
    record('Terminate', `closed: the read-back had read the record ${readsBefore}x when the viewer tab was closed (tab gone: ${viewerGone})`, readsBefore >= 2 && viewerGone, '');
    record('Terminate', 'closed: no GET /workflow-runs/<id> after the tab was closed (0.6 s allowed for a read already in flight), though the poll would have run on (the run was still being stopped)', late.length === 0, JSON.stringify(late.map((n) => [rel(n.t, closedAt), n.status, n.recorded])));
    record('Terminate', 'closed: no warning toast shows after the tab was closed', !toasts.some((t) => WARNING_TOAST.test(t)), JSON.stringify(toasts));
    console.log(`INFO closed: reads before close ${readsBefore}; reads after ${JSON.stringify(reads(net, closedAt).map((n) => [rel(n.t, closedAt), n.recorded]))}; record ${rec?.status}`);
  } finally { await s.browser.close(); await endRun(workflowId); }
}

async function scenarioUnreported() {
  const allow = [/^http 503 GET \S+\/workflow-runs\//, /^console .*WorkflowViewerWidget\]/];
  const s = await stuckSession('unreported', { allow, noLive: true });
  const { page, workflowId, net } = s;
  try {
    flags.failRunReads = true;
    const click = await terminateFromViewer(page);
    const warnedAt = await waitFor(async () => (await probeOf(page)).toasts.find((t) => WARNING_TOAST.test(t.text) && t.t >= click)?.t, POLL_TIMEOUT_MS + 15000, 200);
    flags.failRunReads = false;
    await sleep(1500);
    await shot(page, 'unreported-1-warning');
    const toasts = await toastTexts(page);
    const after = await lastStatus(page);
    const failed = reads(net, click);
    const rec = await recordOf(workflowId);
    record('Terminate', `unreported: one warning toast appears when no final status could be read (${rel(warnedAt, click)} after the click; wanted about 30 s), after ${failed.length} failed reads`,
      !!warnedAt && warnedAt - click >= POLL_TIMEOUT_MS - 1500 && warnedAt - click <= POLL_TIMEOUT_MS + 5000 && failed.every((n) => n.status === 503), JSON.stringify(toasts));
    record('Terminate', 'unreported: exactly one such warning toast', toasts.filter((t) => WARNING_TOAST.test(t)).length === 1, JSON.stringify(toasts));
    record('Terminate', 'unreported: the toolbar is not changed (still the status it had, Terminate button still offered) although the platform ended the run', after.status === 'RUNNING' && after.buttons.includes('terminate') && isTerminal(rec?.status), `toolbar ${JSON.stringify(after)}, record ${rec?.status}`);
  } finally { flags.failRunReads = false; await s.browser.close(); await endRun(workflowId); }
}

try {
  await runScenarios('terminate-status', [
    { name: 'live', run: scenarioLive },
    { name: 'stuck', run: scenarioStuck },
    { name: 'stuck-readback', run: scenarioStuckReadback },
    { name: 'stuck-cancel', run: scenarioStuckCancel },
    { name: 'grace', run: scenarioGrace },
    { name: 'again', run: scenarioAgain },
    { name: 'refused-second', run: scenarioRefusedSecond },
    { name: 'refused', run: scenarioRefused },
    { name: 'closed', run: scenarioClosed },
    { name: 'unreported', run: scenarioUnreported },
  ]);
} finally {
  for (const id of started) await endRun(id).catch((e) => console.warn(`cleanup of ${id} failed: ${e.message}`));
}
finishSuite('terminate-status');
