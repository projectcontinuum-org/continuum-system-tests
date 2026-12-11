// Browser scenarios: node availability in the workflow editor (warning banner, offline icon in the node header, Refresh) and the
// guards that decide whether Run / Play may start (an unregistered node, an unreachable API, a double click, a workflow edited
// while the definitions are being looked up, a node type that is not a valid path segment, a saved definition older than the registry's).
//
// Run (workbench built WITH these changes; stack from `make up`; see the README, "Browser (UI) suites"):
//   WORKBENCH_URL=http://127.0.0.1:3013 PASSTHROUGH=1 ALLOW_HOST_WORKBENCH=true \
//   WORKBENCH_WORKSPACE_ROOT=/abs/path/to/continuum-system-tests/docker/example-workflows \
//   SHOT_DIR=/abs/path/to/screenshots PUPPETEER_PATH=/abs/path/to/node_modules/puppeteer node suites/ui/node-availability.mjs
// A workbench started on the host (theia start) needs the streaming proxy in front (suites/ui/proxy.mjs, :3013). Env: see lib.mjs.
// ONLY=<comma list of scenarios>; an unknown name exits 1. About 14 minutes. Test workflows are written to a temporary workspace; runs
// are started as the `anonymous` tenant under /systest/<runId>/ names (runs cannot be deleted).
//
// The registry's answers are controlled where a scenario needs a state the stack cannot be put in on demand: the test browser answers
// `POST /api/v1/node-explorer/nodes/availability` (a real answer with some statuses replaced, for example EXPIRED, or a 503) and delays,
// fails or rewrites `GET /api/v1/node-explorer/nodes/<id>` (the definition lookup) through the `intercept` option of `launch` in lib.mjs.
// Everything else goes to the real platform: the node type `org.example.NotRegistered` is really unknown to the registry (real UNKNOWN / 404)
// and a Run that is allowed to start really runs (seed table and z-score nodes of the feature-base worker).
//
// Scenarios:
//   banner       the warning banner sits above the canvas (never over the Stop button, with or without a run) and says N nodes are not live without
//                listing them; "Know more" lists each node with its reason (not registered / registration expired) and collapses again; no banner when every node is live.
//   icons        a node whose type is expired or not registered shows the cloud-off icon in its header, a live node does not; every dynamic header item
//                (run actions, offline icon, loop status) sits left of the permanent ones (collapse, settings) with no gap, with and without hover and while a loop runs.
//   refresh      the banner's Refresh button re-checks availability on the open editor (no reload, no new definition lookups): busy while checking, banner and icons go
//                when the answer becomes LIVE, a failing check keeps the previous result and shows a hint; the document is not marked modified and nothing is written to disk.
//   block        Run and Play are refused for a node type that is really not registered (nothing is POSTed, the toast reads "Could not start the workflow./partial run.
//                <title> (<type>) is not registered and cannot run. ..." without a "Not started" lead-in); a Play whose executing set leaves that node out and a Run
//                with an expired (still registered) node are not refused.
//   unreachable  definition lookups failing (503) or hanging block Run and Play with the "could not be reached" message (a hang after about 5 s), nothing starts and a
//                later click works; opening the workflow with the lookup down shows the workflow at once and a non-blocking warning follows (saved definitions used).
//   guard        with the definition lookup slowed down: a double click on Run, and Run together with Play, send exactly one start; a node moved while the lookup is
//                pending is still moved and sent that way; a node of an already looked-up type added meanwhile still starts; a node of a new type added meanwhile refuses
//                the start ("The workflow changed while it was being prepared. Try again.") and the next attempt starts.
//   badid        a node whose type is `..` is reported as not registered by Run, never as an unreachable API, and no request for `/nodes/..` is sent.
//   schema       a saved definition older than the registry's is refreshed in the background after the workflow is opened (the node dialog shows the registry's schema,
//                nothing is written to disk) and Run / Play send the refreshed one.
//   open         with the node lookups and the availability check held, the workflow is on the canvas at once and can be edited; the banner, the offline icon and the
//                refreshed definitions arrive later; an edit made before the answers survives; a refresh that changes a definition leaves a clean document unmodified and
//                writes nothing; lookups that never answer give a non-blocking warning about 5 s after they started.
//   queue        a workflow of 12 node types: at most 4 definition requests at the same time, one per type, releasing one starts exactly the next.
//   runjoin      Run and Play pressed while the background lookups run join them (no type asked twice at the same time), are not refused for a long queue wait, and hung
//                lookups refuse them with the "could not be reached" message.
//   tabclose     closing the editor tab while lookups are held and queued starts no further lookup and shows no warning.
//   selected     a node dropped from the palette and never clicked: Run, Play, validate and the flow-variables request are accepted (no 400) and Run starts.
import fs from 'node:fs';
import path from 'node:path';
import { nodeTemplates, workflowNode, edge, workflowOf, LOOP_NODE_MODEL } from '../../lib/loopmodel.js';
import { cheapLimitLoop } from '../../lib/loopscenarios.js';
import {
  API, launch, record, shot, sleep, makeWorkspace, removeWorkspace, openWorkflow, runScenarios, finishSuite, waitFor,
  canvasNodes, saveWorkflow, openPalette, dragFromPalette, drag, dblclick,
} from './lib.mjs';
import { api } from './platform-api.mjs';

const runId = Date.now().toString(36);
const ws = makeWorkspace(runId, 'node-availability');
process.on('exit', () => { if (!process.env.KEEP) removeWorkspace(ws); });
const FIXTURE = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../fixtures/workflows/anomaly-detector.json');
const templates = nodeTemplates(JSON.parse(fs.readFileSync(FIXTURE, 'utf8')));
const SCORE_MODEL = templates.AnomalyDetectorZScoreNodeModel.nodeModel;
const GHOST_MODEL = 'org.example.NotRegistered';
const SEED_ROWS = '[{"value": 1}, {"value": 20}, {"value": 30}]';
const base = (label, registeredLoop) => ({ runId, tenant: 'anonymous', label, templates, registeredLoop });

// ------------------------------------------------------------------------------------------------ workflows
const seedNode = () => workflowNode({ id: 'seed', template: templates.CreateTableNodeModel, properties: { jsonArrayString: SEED_ROWS }, x: 0 });
const scoreNode = (id, x, y = 60) => workflowNode({ id, template: templates.AnomalyDetectorZScoreNodeModel, x, y });

/** A z-score node whose type the registry has never seen (a real UNKNOWN / 404). */
function unregisteredNode(id, x, y = 60, { title = 'Ghost Node', model = GHOST_MODEL } = {}) {
  const node = workflowNode({ id, template: templates.AnomalyDetectorZScoreNodeModel, x, y });
  Object.assign(node.data, { id: model, nodeModel: model, title });
  return node;
}

/** `seed` -> `a` and `seed` -> `ghost` (the unregistered one). */
const withGhost = (label, ids = ['a']) => workflowOf({
  ...base(label),
  nodes: [seedNode(), ...ids.map((id, i) => scoreNode(id, 300, 60 + i * 200)), unregisteredNode('ghost', 600, 60)],
  edges: [...ids.map((id) => edge('seed', 'data', id, 'data')), edge('seed', 'data', 'ghost', 'data')],
});
/** `seed` -> `a`, every type registered. */
const simple = (label) => workflowOf({ ...base(label), nodes: [seedNode(), scoreNode('a', 300)], edges: [edge('seed', 'data', 'a', 'data')] });

const writeWorkflow = (file, model) => { fs.writeFileSync(path.join(ws, file), JSON.stringify(model)); return file; };
const filePath = (file) => path.join(ws, file);

async function registeredLoop() {
  const r = await api('GET', `/api/v1/node-explorer/search?query=${LOOP_NODE_MODEL}`);
  const info = (r.json ?? []).flatMap((c) => c.children ?? []).find((c) => c.id === LOOP_NODE_MODEL)?.nodeInfo;
  if (!info) throw new Error('the built-in Loop is not registered in the node explorer (is the orchestration service up?)');
  return info;
}
/** `seed` -> [L: `score`] and `after` (about 30 s of iterations: long enough to look at a running editor, then it is stopped). */
const longRunning = async (label) => cheapLimitLoop(base(label, await registeredLoop()), 200);

// ------------------------------------------------------------------------------------------------ the platform, as the test browser sees it
/** Errors a scenario provokes on purpose: the registry has no such node (404), the lookups are made to fail (503) or to never answer. */
const UNREGISTERED_LOOKUP = [/^http 404 GET \S*\/node-explorer\/nodes\//];
const PLATFORM_REJECTS_GHOST = [/^http 400 POST \S*\/workflow\/partial/];
const FAILED_RECHECK = [/^http 503 POST \S*\/node-explorer\/nodes\/availability/, /^console .*Unable to check node availability/];
const OUTAGE = [/^http 503 (GET|POST) \S*\/node-explorer\/nodes\//, /^console Failed to load resource: net::ERR_/, /^console .*Unable to check node availability/];
const json = (status, body) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const attempt = async (fn) => { try { await fn(); } catch { /* the page is gone or the request was already answered */ } };

/**
 * What the platform answers to the editor's node lookups and what it is sent, for one browser.
 * `statuses` replaces the real availability of node types (`{ [nodeModel]: 'EXPIRED' | 'LIVE' | 'UNKNOWN' }`); `availability` / `definition` are `real`,
 * `fail` (503) or `hang` (no answer for `holdMs`, then the request is aborted); `*DelayMs` slows the real answer down; `definitionOverride` rewrites the
 * real definition of a type. `starts` are the POSTs to /workflow and /workflow/partial, `nodeRequests` every request under /node-explorer/ other than the palette.
 */
function makeNet() {
  const net = {
    statuses: {}, availability: 'real', availabilityDelayMs: 0, definition: 'real', definitionDelayMs: 0, holdMs: 8000, definitionOverride: {},
    availabilityCalls: [], definitionCalls: [], starts: [], nodeRequests: [], responses: [],
    /** `hold`: every definition request waits (in `held`) until `releaseOne()` / `releaseAll()`. `inFlight` counts the requests the editor has sent and not yet had answered. */
    hold: false, held: [], inFlight: 0, maxInFlight: 0, perId: {}, activePerId: {}, maxActivePerId: 0, answered: 0, availabilityAnswered: 0,
  };
  net.releaseOne = () => { net.held.shift()?.(); };
  net.releaseAll = () => { net.hold = false; while (net.held.length) net.held.shift()(); };
  const availability = async (req) => {
    const ids = JSON.parse(req.postData() || '{}').nodeIds ?? [];
    net.availabilityCalls.push({ ids, at: Date.now() });
    if (net.availabilityDelayMs) await sleep(net.availabilityDelayMs);
    if (net.availability === 'fail') return attempt(() => req.respond({ status: 503, body: 'unavailable' }));
    if (net.availability === 'hang') { await sleep(net.holdMs); return attempt(() => req.abort('failed')); }
    if (!ids.some((id) => net.statuses[id])) return attempt(() => req.continue());
    const real = await fetch(`${API}/api/v1/node-explorer/nodes/availability`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ nodeIds: ids }) });
    const answer = await real.json();
    return attempt(() => req.respond(json(real.status, { ...answer, nodes: (answer.nodes ?? []).map((n) => ({ ...n, status: net.statuses[n.nodeId] ?? n.status })) })));
  };
  const definition = async (req, id) => {
    net.definitionCalls.push({ id, at: Date.now() });
    net.perId[id] = (net.perId[id] ?? 0) + 1;
    net.activePerId[id] = (net.activePerId[id] ?? 0) + 1;
    net.maxActivePerId = Math.max(net.maxActivePerId, net.activePerId[id]);
    net.inFlight += 1;
    net.maxInFlight = Math.max(net.maxInFlight, net.inFlight);
    try {
      if (net.definition === 'hang') { await sleep(net.holdMs); return attempt(() => req.abort('failed')); }
      if (net.hold) await new Promise((resolve) => net.held.push(resolve));
      if (net.definitionDelayMs) await sleep(net.definitionDelayMs);
      if (net.definition === 'fail') return attempt(() => req.respond({ status: 503, body: 'unavailable' }));
      const rewrite = net.definitionOverride[id];
      if (!rewrite) return await attempt(() => req.continue());
      const real = await fetch(`${API}/api/v1/node-explorer/nodes/${encodeURIComponent(id)}`);
      return await attempt(async () => req.respond(json(real.status, rewrite(await real.json()))));
    } finally { net.inFlight -= 1; net.activePerId[id] -= 1; net.answered += 1; }
  };
  net.intercept = async (req, url) => {
    const rest = url.pathname.startsWith('/api-server/api/v1/') ? url.pathname.slice('/api-server/api/v1/'.length) : null;
    if (rest === null) return false;
    if (req.method() === 'POST' && (rest === 'workflow' || rest === 'workflow/partial')) {
      net.starts.push({ path: `/${rest}`, body: JSON.parse(req.postData() || 'null'), at: Date.now() });
      return false;
    }
    if (!rest.startsWith('node-explorer/') || rest.startsWith('node-explorer/search') || rest.startsWith('node-explorer/children')) return false;
    net.nodeRequests.push(`${req.method()} ${url.pathname}`);
    if (req.method() === 'POST' && rest === 'node-explorer/nodes/availability') { await availability(req); net.availabilityAnswered += 1; return true; }
    const lookup = rest.match(/^node-explorer\/nodes\/([^/]+)$/);
    if (req.method() === 'GET' && lookup) { await definition(req, decodeURIComponent(lookup[1])); return true; }
    return false;
  };
  net.partialStarts = () => net.starts.filter((s) => s.path === '/workflow/partial');
  net.fullStarts = () => net.starts.filter((s) => s.path === '/workflow');
  return net;
}

// ------------------------------------------------------------------------------------------------ the page
/** Toasts (Theia notifications) of the page, newest last, recorded as they appear. */
const TOAST_PROBE = () => {
  const probe = window.__probe = { toasts: [] };
  const seen = new WeakSet();
  const scan = () => {
    for (const e of document.querySelectorAll('.theia-notification-list-item')) {
      if (seen.has(e)) continue;
      seen.add(e);
      probe.toasts.push({ t: Date.now(), text: e.innerText.replace(/\s+/g, ' ').trim() });
    }
  };
  new MutationObserver(scan).observe(document, { childList: true, subtree: true });
  setInterval(scan, 100);
};

async function openEditor(file, net, { allow = [], settle = 1500 } = {}) {
  const { browser, page } = await launch({ allow, intercept: net.intercept });
  page.on('response', (r) => { if (/\/api-server\/api\/v1\/workflow/.test(r.url()) && r.request().method() === 'POST') net.responses.push({ url: new URL(r.url()).pathname.replace('/api-server/api/v1', ''), status: r.status() }); });
  await page.evaluateOnNewDocument(TOAST_PROBE);
  const openedAt = Date.now();
  await openWorkflow(page, ws, file, { settle: settle === 0 ? 0 : 2500 });
  const workflowOpenedAt = Date.now();
  try { await page.waitForSelector('.react-flow__node', { timeout: 30000 }); } catch (e) { await shot(page, 'node-availability-open-failed'); throw e; }
  if (process.env.DEBUG_TIMING) console.log(`timing: openWorkflow ${workflowOpenedAt - openedAt} ms, canvas ${Date.now() - workflowOpenedAt} ms after, first lookup ${net.definitionCalls[0] ? net.definitionCalls[0].at - openedAt : 'none'} ms after start`);
  if (settle) await sleep(settle);
  return { browser, page, net, file };
}
const close = (ctx) => ctx.browser.close().catch(() => {});

const testId = (id) => `[data-testid="${id}"]`;
const exists = (page, sel) => page.evaluate((s) => !!document.querySelector(s), sel);
const textOf = (page, sel) => page.evaluate((s) => document.querySelector(s)?.innerText.replace(/\s+/g, ' ').trim() ?? null, sel);
const rectOf = (page, sel) => page.evaluate((s) => { const e = document.querySelector(s); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, right: r.right, bottom: r.bottom, w: r.width, h: r.height }; }, sel);
const toasts = (page) => page.evaluate(() => window.__probe.toasts.map((t) => t.text));
/** Closes every toast and forgets the recorded ones (Theia shows an identical message only once while it is still up). */
const clearToasts = async (page) => {
  await page.evaluate(() => { document.querySelectorAll('.theia-notification-list-item .codicon-close').forEach((b) => b.click()); window.__probe.toasts.length = 0; });
  await sleep(600);
};
const waitToast = (page, re, timeoutMs = 15000) => waitFor(async () => (await toasts(page)).find((t) => re.test(t)), timeoutMs, 150);
const waitBanner = (page, present = true, timeoutMs = 20000) => waitFor(async () => (await exists(page, testId('unavailable-nodes-banner'))) === present, timeoutMs, 200);
const isDirty = (page) => page.evaluate(() => !![...document.querySelectorAll('.lm-TabBar-tab')].find((t) => t.classList.contains('theia-mod-dirty') && /\.cwf/.test(t.innerText)));
const runPanelShown = (page) => exists(page, testId('run-status-panel'));
const waitUnlocked = (page, timeoutMs = 120000) => waitFor(async () => !(await runPanelShown(page)), timeoutMs, 300);
const offlineIcons = (page) => page.evaluate(() => [...document.querySelectorAll('[data-testid^="node-offline-icon-"]')].map((e) => e.getAttribute('data-testid').replace('node-offline-icon-', '')));
const clickRun = (page) => page.click(testId('run-workflow-button'));
const startedCount = (ctx) => ctx.net.starts.length;

/** The editor marks a freshly opened test file dirty on load (it normalises the node data), so save once to start from a clean document. */
async function startClean(page) {
  if (await isDirty(page)) await saveWorkflow(page);
  return !(await isDirty(page));
}

async function hoverNode(page, id) {
  const n = (await canvasNodes(page)).find((x) => x.id === id);
  if (!n) throw new Error(`node ${id} is not on the canvas`);
  await page.mouse.move(n.cx, n.cy, { steps: 3 });
  await sleep(250);
  return n;
}
/** The control of a node (hover first, as a user does); null when the node has none. */
async function control(page, kind, id) { await hoverNode(page, id); return page.$(testId(`node-${kind}-button-${id}`)); }
/** Play and Reset are one toggle: a node that holds a result shows Reset, so playing it again is Reset, then Play. */
async function clickPlay(page, id) {
  if (!(await control(page, 'play', id)) && (await control(page, 'reset', id))) { await (await control(page, 'reset', id)).click(); await sleep(400); }
  const button = await control(page, 'play', id);
  if (!button) throw new Error(`node ${id} has no Play button`);
  await button.click();
}
/** Click Run and Play (and Reset first when needed) in one browser tick, the way two fast clicks arrive. */
const clickInOneTick = (page, selectors) => page.evaluate((list) => { for (const s of list) document.querySelector(s)?.click(); }, selectors);

/** The header items of a node: kind, left edge, right edge. Kinds: run-actions, offline, status, collapse, settings, lead (the identity area). */
const headerItems = (page, nodeId) => page.evaluate((id) => {
  const node = document.querySelector(`.react-flow__node[data-id="${id}"]`);
  const row = node?.querySelector('.loop-node-actions') ?? node?.querySelector('.node-header-controls');
  if (!row) return null;
  const kindOf = (e) => {
    const c = e.className?.toString() ?? '';
    if (c.includes('node-run-actions')) return 'run-actions';
    if (c.includes('node-offline-icon')) return 'offline';
    if (c.includes('MuiCircularProgress') || c.includes('loop-node-status')) return 'status';
    if (e.getAttribute('data-testid') === 'loop-collapse-toggle') return 'collapse';
    if (/settings-button/.test(c)) return 'settings';
    return `other(${c.slice(0, 40)})`;
  };
  return [...row.children].map((e) => { const r = e.getBoundingClientRect(); return { kind: kindOf(e), x: Math.round(r.x * 10) / 10, right: Math.round(r.right * 10) / 10, w: r.width }; });
}, nodeId);
const ORDER = ['run-actions', 'offline', 'status', 'collapse', 'settings'];
/** Dynamic items come before permanent ones, in this order, and neighbouring visible items touch (at most 8 px apart). */
function headerProblems(items) {
  if (!items) return ['no header row'];
  const problems = [];
  const kinds = items.map((i) => i.kind);
  if (kinds.some((k) => !ORDER.includes(k))) problems.push(`unknown item in ${kinds.join(',')}`);
  const idx = kinds.map((k) => ORDER.indexOf(k));
  if (idx.some((v, i) => i > 0 && v < idx[i - 1])) problems.push(`order ${kinds.join(',')}`);
  const visible = items.filter((i) => i.w > 0);
  for (let i = 1; i < visible.length; i++) if (visible[i].x - visible[i - 1].right > 8) problems.push(`gap ${Math.round(visible[i].x - visible[i - 1].right)}px before ${visible[i].kind}`);
  return problems;
}

async function startLongRun(label, statuses) {
  const net = makeNet();
  Object.assign(net.statuses, statuses);
  const ctx = await openEditor(writeWorkflow(`${label}.cwf`, await longRunning(label)), net, { allow: [] });
  // A full Run does not lock the editor; a Play does (the Stop button shows), and Play on a loop member runs the whole loop.
  await clickPlay(ctx.page, 'score');
  if (!(await waitFor(() => exists(ctx.page, testId('run-stop-button')), 30000, 150))) {
    await shot(ctx.page, `node-availability-${label}-no-stop`);
    throw new Error(`the long run did not lock the editor (no Stop button); starts=${JSON.stringify(net.starts.map((s) => s.path))} toasts=${(await toasts(ctx.page)).join(' | ')}`);
  }
  await sleep(1500);
  return ctx;
}
async function stopRun(ctx) {
  await attempt(() => ctx.page.click(testId('run-stop-button')));
  return waitUnlocked(ctx.page, 90000);
}

// ------------------------------------------------------------------------------------------------ banner
async function banner() {
  const net = makeNet();
  net.statuses[SCORE_MODEL] = 'EXPIRED';
  const wf = workflowOf({ ...base('banner'), nodes: [seedNode(), scoreNode('z1', 300), unregisteredNode('ghost', 600, 200)], edges: [edge('seed', 'data', 'z1', 'data')] });
  const ctx = await openEditor(writeWorkflow('banner.cwf', wf), net, { allow: UNREGISTERED_LOOKUP });
  const { page } = ctx;
  try {
    const shown = await waitBanner(page);
    record('Banner', 'a workflow with a not-registered and an expired node shows the warning banner', shown);
    const summary = await textOf(page, testId('unavailable-nodes-summary'));
    record('Banner', 'the banner says how many nodes are not live', /^2 nodes in this workflow are not live$/.test(summary ?? ''), summary);
    const above = await page.evaluate(() => {
      const b = document.querySelector('[data-testid="unavailable-nodes-banner"]').getBoundingClientRect();
      const c = document.querySelector('.react-flow').getBoundingClientRect();
      return { bannerBottom: b.bottom, canvasTop: c.top, canvasHeight: c.height };
    });
    record('Banner', 'the banner is a strip above the canvas (does not overlap it)', above.bannerBottom <= above.canvasTop + 1, JSON.stringify(above));
    const collapsedText = await textOf(page, testId('unavailable-nodes-banner'));
    record('Banner', 'collapsed by default: no node list and no node names or reasons in the banner',
      !(await exists(page, testId('unavailable-nodes-list'))) && !/Ghost Node|Anomaly Detector|org\.example|registration expired/.test(collapsedText ?? '') && (await page.$eval(testId('unavailable-nodes-toggle'), (e) => e.getAttribute('aria-expanded'))) === 'false', collapsedText);
    await shot(page, 'node-availability-banner-collapsed');

    await page.click(testId('unavailable-nodes-toggle'));
    await waitFor(() => exists(page, testId('unavailable-nodes-list')), 5000, 150);
    const items = await page.$$eval(testId('unavailable-nodes-item'), (els) => els.map((e) => e.innerText.replace(/\s+/g, ' ').trim()));
    const ghost = items.find((t) => t.includes('Ghost Node'));
    const expired = items.find((t) => t.includes('Anomaly Detector'));
    record('Banner', '"Know more" lists the not-registered node with its type and reason', items.length === 2 && !!ghost && ghost.includes(GHOST_MODEL) && ghost.includes('not registered'), items.join(' | '));
    record('Banner', '"Know more" lists the expired node with its reason', !!expired && expired.includes('registration expired'), expired);
    record('Banner', 'the toggle reports aria-expanded=true while open', (await page.$eval(testId('unavailable-nodes-toggle'), (e) => e.getAttribute('aria-expanded'))) === 'true');
    await shot(page, 'node-availability-banner-expanded');
    await page.click(testId('unavailable-nodes-toggle'));
    const collapsedAgain = await waitFor(async () => !(await exists(page, testId('unavailable-nodes-list'))), 5000, 150);
    record('Banner', 'collapsing again hides the list', collapsedAgain);

    // The top-right panel of the canvas (lock icon / Stop button) while nothing runs.
    const panel = await rectOf(page, '.react-flow__panel.top.right');
    const bannerBox = await rectOf(page, testId('unavailable-nodes-banner'));
    record('Banner', 'the banner does not cover the canvas top-right panel while no run is active (the panel only exists during a run, so none is there)', !panel || bannerBox.bottom <= panel.y + 1, JSON.stringify({ banner: bannerBox, panel }));
  } catch (e) { await shot(page, 'node-availability-banner-failure').catch(() => undefined); throw e; } finally { await close(ctx); }

  // Every node live: no banner.
  const liveNet = makeNet();
  const live = await openEditor(writeWorkflow('banner-live.cwf', simple('banner-live')), liveNet);
  try {
    const checked = await waitFor(() => liveNet.availabilityCalls.length > 0, 20000, 200);
    await sleep(2500);
    record('Banner', 'every node live: the availability was checked and no banner shows', checked && !(await exists(live.page, testId('unavailable-nodes-banner'))), JSON.stringify(liveNet.availabilityCalls.map((c) => c.ids)));
    await shot(live.page, 'node-availability-banner-live');
  } finally { await close(live); }

  // The Stop button of a running workflow is never covered by the banner, collapsed or expanded.
  const run = await startLongRun('banner-run', { [SCORE_MODEL]: 'EXPIRED' });
  const { page: runPage } = run;
  try {
    record('Banner', 'the banner shows while a run is active', await waitBanner(runPage, true, 15000));
    for (const expandedState of [false, true]) {
      if (expandedState) { await runPage.click(testId('unavailable-nodes-toggle')); await sleep(800); }
      const geometry = await runPage.evaluate(() => {
        const b = document.querySelector('[data-testid="unavailable-nodes-banner"]').getBoundingClientRect();
        const s = document.querySelector('[data-testid="run-stop-button"]');
        const r = s.getBoundingClientRect();
        const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
        return { bannerBottom: b.bottom, stopTop: r.top, stopVisible: r.width > 0 && r.height > 0, topmostIsStop: !!hit && (s === hit || s.contains(hit)) };
      });
      record('Banner', `the Stop button is fully visible below the ${expandedState ? 'expanded' : 'collapsed'} banner`, geometry.stopVisible && geometry.bannerBottom <= geometry.stopTop + 1 && geometry.topmostIsStop, JSON.stringify(geometry));
      await shot(runPage, `node-availability-banner-stop-${expandedState ? 'expanded' : 'collapsed'}`);
    }
  } catch (e) { await shot(runPage, 'node-availability-banner-run-failure').catch(() => undefined); throw e; } finally { await stopRun(run); await close(run); }
}

// ------------------------------------------------------------------------------------------------ icons
async function icons() {
  const net = makeNet();
  net.statuses[SCORE_MODEL] = 'EXPIRED';
  net.statuses[LOOP_NODE_MODEL] = 'EXPIRED';
  const wf = cheapLimitLoop(base('icons', await registeredLoop()), 3);
  wf.nodes.push(unregisteredNode('ghost', 600, 400));
  const ctx = await openEditor(writeWorkflow('icons.cwf', wf), net, { allow: UNREGISTERED_LOOKUP });
  const { page } = ctx;
  try {
    await waitBanner(page);
    await sleep(500);
    const withIcon = await offlineIcons(page);
    record('Icons', 'nodes of an expired or unregistered type show the offline icon; the live node does not',
      ['L', 'score', 'after', 'ghost'].every((id) => withIcon.includes(id)) && !withIcon.includes('seed'), `icons on: ${withIcon.join(',')}`);
    const label = await page.$eval(testId('node-offline-icon-ghost'), (e) => e.getAttribute('aria-label'));
    const labelExpired = await page.$eval(testId('node-offline-icon-after'), (e) => e.getAttribute('aria-label'));
    record('Icons', 'the icon names the reason', label === 'Node is not live: not registered' && labelExpired === 'Node is not live: registration expired', `${label} | ${labelExpired}`);

    for (const [id, kinds, what] of [['seed', ['run-actions', 'settings'], 'a live node'], ['score', ['run-actions', 'offline', 'settings'], 'an expired node'],
      ['ghost', ['run-actions', 'offline', 'settings'], 'an unregistered node'], ['L', ['run-actions', 'offline', 'collapse', 'settings'], 'an expired loop']]) {
      const idle = await headerItems(page, id);
      await hoverNode(page, id);
      const hovered = await headerItems(page, id);
      const problems = [...headerProblems(idle), ...headerProblems(hovered)];
      const shifted = idle && hovered && idle.some((item, i) => Math.abs(item.x - hovered[i]?.x) > 0.6);
      record('Icons', `header of ${what} lists ${kinds.join(' < ')} left to right, no gap, nothing moves on hover`,
        JSON.stringify(idle?.map((i) => i.kind)) === JSON.stringify(kinds) && problems.length === 0 && !shifted, `${JSON.stringify(idle)} problems=${problems.join('; ')} shifted=${shifted}`);
    }
    const playVisible = await exists(page, testId('node-play-button-score'));
    record('Icons', 'the hover Play button of the expired node sits left of its offline icon', playVisible && await page.evaluate(() => {
      const play = document.querySelector('[data-testid="node-play-button-score"]').getBoundingClientRect();
      const off = document.querySelector('[data-testid="node-offline-icon-score"]').getBoundingClientRect();
      return play.right <= off.x + 0.5;
    }));
    await hoverNode(page, 'score');
    await shot(page, 'node-availability-icons-hover');
  } catch (e) { await shot(page, 'node-availability-icons-failure').catch(() => undefined); throw e; } finally { await close(ctx); }

  // While a loop runs, its status joins the header: still dynamic items first, collapse and settings last.
  const run = await startLongRun('icons-run', { [SCORE_MODEL]: 'EXPIRED', [LOOP_NODE_MODEL]: 'EXPIRED' });
  try {
    await waitBanner(run.page, true, 15000);
    const loopHeader = await headerItems(run.page, 'L');
    const kinds = loopHeader?.map((i) => i.kind);
    record('Icons', 'a running expired loop: run actions, offline icon, status, collapse, settings left to right with no gap',
      JSON.stringify(kinds) === JSON.stringify(['run-actions', 'offline', 'status', 'collapse', 'settings']) && headerProblems(loopHeader).length === 0, JSON.stringify(loopHeader));
    const memberHeader = await headerItems(run.page, 'score');
    record('Icons', 'a running expired node keeps run actions, offline icon, settings in order with no gap',
      JSON.stringify(memberHeader?.map((i) => i.kind)) === JSON.stringify(['run-actions', 'offline', 'settings']) && headerProblems(memberHeader).length === 0, JSON.stringify(memberHeader));
    await shot(run.page, 'node-availability-icons-running');
  } catch (e) { await shot(run.page, 'node-availability-icons-run-failure').catch(() => undefined); throw e; } finally { await stopRun(run); await close(run); }
}

// ------------------------------------------------------------------------------------------------ refresh
async function refresh() {
  const net = makeNet();
  net.statuses[SCORE_MODEL] = 'EXPIRED';
  const file = writeWorkflow('refresh.cwf', simple('refresh'));
  const ctx = await openEditor(file, net, { allow: FAILED_RECHECK });
  const { page } = ctx;
  try {
    record('Refresh', 'setup: the expired node shows the banner and its icon', await waitBanner(page) && (await offlineIcons(page)).join() === 'a', (await offlineIcons(page)).join());
    record('Refresh', 'setup: the document starts clean', await startClean(page));
    const bytesBefore = fs.readFileSync(filePath(file), 'utf8');
    await page.evaluate(() => { window.__sameDocument = 'yes'; });
    const lookupsBefore = net.definitionCalls.length;
    const callsBefore = net.availabilityCalls.length;
    const refreshButton = testId('unavailable-nodes-refresh');

    // A failing check keeps the previous result and says so.
    net.availability = 'fail';
    await page.click(refreshButton);
    const hinted = await waitFor(() => exists(page, testId('unavailable-nodes-refresh-error')), 8000, 150);
    record('Refresh', 'a failing re-check shows a hint and keeps the banner and the icon (not silent)',
      hinted && /Could not re-check node availability/.test((await textOf(page, testId('unavailable-nodes-refresh-error'))) ?? '') && (await exists(page, testId('unavailable-nodes-banner'))) && (await offlineIcons(page)).join() === 'a');
    record('Refresh', 'after the failed check the button is enabled again', await waitFor(async () => !(await page.$eval(refreshButton, (b) => b.disabled)), 5000, 150));
    await shot(page, 'node-availability-refresh-failed');

    // A check that is slow: the button is disabled and busy; a second click is not a second request.
    net.availability = 'real';
    net.availabilityDelayMs = 1500;
    const callsBeforeSlow = net.availabilityCalls.length;
    await page.click(refreshButton);
    await sleep(300);
    const busy = await page.$eval(refreshButton, (b) => ({ disabled: b.disabled, spinner: !!b.querySelector('.MuiCircularProgress-root') }));
    await attempt(() => page.click(refreshButton));
    record('Refresh', 'while the check runs the button is disabled and shows a spinner', busy.disabled && busy.spinner, JSON.stringify(busy));
    await shot(page, 'node-availability-refresh-busy');
    await waitFor(async () => !(await page.$eval(refreshButton, (b) => b.disabled).catch(() => false)), 8000, 150);
    record('Refresh', 'a successful re-check clears the failure hint; one availability request per click', !(await exists(page, testId('unavailable-nodes-refresh-error'))) && net.availabilityCalls.length === callsBeforeSlow + 1, `calls ${callsBeforeSlow} -> ${net.availabilityCalls.length}`);

    // The node becomes live: banner and icon go.
    net.statuses = {};
    net.availabilityDelayMs = 0;
    await page.click(refreshButton);
    const cleared = await waitBanner(page, false, 8000);
    record('Refresh', 'when the answer becomes LIVE the banner and the node icon disappear', cleared && (await offlineIcons(page)).length === 0, (await offlineIcons(page)).join());
    await shot(page, 'node-availability-refresh-live');
    record('Refresh', 'the same editor was kept: no reload and no new definition lookups', (await page.evaluate(() => window.__sameDocument)) === 'yes' && net.definitionCalls.length === lookupsBefore && net.availabilityCalls.length > callsBefore, `lookups ${lookupsBefore} -> ${net.definitionCalls.length}`);
    await sleep(1500);
    record('Refresh', 'the document is not marked modified and nothing was written to disk', !(await isDirty(page)) && fs.readFileSync(filePath(file), 'utf8') === bytesBefore);
  } catch (e) { await shot(page, 'node-availability-refresh-failure').catch(() => undefined); throw e; } finally { await close(ctx); }
}

// ------------------------------------------------------------------------------------------------ block
const START_REFUSED = `Could not start the workflow. Ghost Node (${GHOST_MODEL}) is not registered and cannot run. Register it again, then try again.`;
const PLAY_REFUSED = `Could not start the partial run. Ghost Node (${GHOST_MODEL}) is not registered and cannot run. Register it again, then try again.`;

async function block() {
  const net = makeNet();
  const ctx = await openEditor(writeWorkflow('block.cwf', withGhost('block')), net, { allow: [...UNREGISTERED_LOOKUP, ...PLATFORM_REJECTS_GHOST] });
  const { page } = ctx;
  try {
    await waitBanner(page);
    await clickRun(page);
    const refusedRun = await waitToast(page, /Could not start the workflow\./);
    await sleep(1000);
    record('Block', 'Run with a not-registered node is refused with the register-it-again message', refusedRun?.includes(START_REFUSED) ?? false, refusedRun);
    record('Block', 'the Run refusal has no "Not started" lead-in', !!refusedRun && !/Not started/i.test(refusedRun) && !/Could not start the workflow\. Could not/.test(refusedRun), refusedRun);
    record('Block', 'nothing was POSTed to /workflow and the editor stays unlocked', startedCount(ctx) === 0 && !(await runPanelShown(page)), JSON.stringify(net.starts.map((s) => s.path)));
    await shot(page, 'node-availability-block-run');

    await clickPlay(page, 'ghost');
    const refusedPlay = await waitToast(page, /Could not start the partial run\./);
    await sleep(1000);
    record('Block', 'Play on the not-registered node is refused with the partial-run message', refusedPlay?.includes(PLAY_REFUSED) ?? false, refusedPlay);
    record('Block', 'the Play refusal has no "Not started" lead-in', !!refusedPlay && !/Not started/i.test(refusedPlay), refusedPlay);
    record('Block', 'nothing was POSTed to /workflow/partial', startedCount(ctx) === 0, JSON.stringify(net.starts.map((s) => s.path)));
    await shot(page, 'node-availability-block-play');

    // Play on a node that does not need the unregistered one is not refused.
    await clickPlay(page, 'a');
    const started = await waitFor(() => net.partialStarts().length === 1, 30000, 150);
    record('Block', 'Play on a node whose executing set excludes the not-registered node is sent to the platform', started && net.partialStarts()[0].body?.targetNodeId === 'a', JSON.stringify(net.starts.map((s) => [s.path, s.body?.targetNodeId])));
    // The client lets it through; the platform itself still validates the whole graph, so it answers 400 for the ghost node (its own message, not the client refusal).
    const platformToast = await waitToast(page, /Could not start the partial run\. Invalid workflow/);
    record('Block', 'that Play is not refused by the client: the platform answers with its own validation error', !!platformToast && !/Register it again/.test(platformToast.split('Could not start the partial run. Invalid workflow')[1] ?? ''), platformToast?.slice(0, 200));
    await shot(page, 'node-availability-block-play-other');
  } catch (e) { await shot(page, 'node-availability-block-failure').catch(() => undefined); throw e; } finally { await close(ctx); }

  // An expired node is still registered: it never blocks a Run.
  const expiredNet = makeNet();
  expiredNet.statuses[SCORE_MODEL] = 'EXPIRED';
  const expired = await openEditor(writeWorkflow('block-expired.cwf', simple('block-expired')), expiredNet);
  try {
    record('Block', 'setup: the expired node shows the banner', await waitBanner(expired.page));
    await clickRun(expired.page);
    const started = await waitFor(() => expiredNet.fullStarts().length === 1, 30000, 150);
    record('Block', 'Run with an expired (still registered) node is sent to the platform', started);
    record('Block', 'no refusal toast for the expired node', !(await toasts(expired.page)).some((t) => /Could not start|cannot run/.test(t)), (await toasts(expired.page)).join(' | '));
    await waitUnlocked(expired.page, 120000);
    await shot(expired.page, 'node-availability-block-expired');
  } finally { await close(expired); }
}

// ------------------------------------------------------------------------------------------------ unreachable
const UNREACHABLE = (lead) => new RegExp(`${lead} The current definition of .+ could not be loaded because the API server could not be reached\\. Check that it is running, then try again\\.`);

async function unreachable() {
  const net = makeNet();
  const ctx = await openEditor(writeWorkflow('unreachable.cwf', simple('unreachable')), net, { allow: OUTAGE });
  const { page } = ctx;
  try {
    // 503 on both lookups.
    net.definition = 'fail';
    net.availability = 'fail';
    await clickRun(page);
    const runToast = await waitToast(page, /Could not start the workflow\./, 10000);
    record('Unreachable', 'lookups answering 503: Run is refused with the "could not be reached" message', UNREACHABLE('Could not start the workflow\\.').test(runToast ?? ''), runToast);
    await clickPlay(page, 'a');
    const playToast = await waitToast(page, /Could not start the partial run\./, 10000);
    record('Unreachable', 'lookups answering 503: Play is refused with the "could not be reached" message', UNREACHABLE('Could not start the partial run\\.').test(playToast ?? ''), playToast);
    record('Unreachable', 'nothing was started and the editor stays unlocked', startedCount(ctx) === 0 && !(await runPanelShown(page)), JSON.stringify(net.starts));
    await shot(page, 'node-availability-unreachable-503');

    // A lookup that never answers: refused after about 5 seconds.
    net.definition = 'hang';
    net.availability = 'real';
    await clearToasts(page);
    const toastsBefore = (await toasts(page)).length;
    const clickedAt = Date.now();
    await clickRun(page);
    const hungRun = await waitFor(async () => (await toasts(page)).slice(toastsBefore).find((t) => /Could not start the workflow\./.test(t)), 15000, 100);
    const runAfter = Date.now() - clickedAt;
    record('Unreachable', 'a hanging lookup refuses Run after about 5 s with the "could not be reached" message', !!hungRun && runAfter >= 4500 && runAfter <= 8000 && UNREACHABLE('Could not start the workflow\\.').test(hungRun), `${runAfter} ms: ${hungRun}`);
    await clearToasts(page);
    const playToastsBefore = (await toasts(page)).length;
    const playClickedAt = Date.now();
    await clickPlay(page, 'a');
    const hungPlay = await waitFor(async () => (await toasts(page)).slice(playToastsBefore).find((t) => /Could not start the partial run\./.test(t)), 15000, 100);
    const playAfter = Date.now() - playClickedAt;
    record('Unreachable', 'a hanging lookup refuses Play after about 5 s with the "could not be reached" message', !!hungPlay && playAfter >= 4500 && playAfter <= 8000 && UNREACHABLE('Could not start the partial run\\.').test(hungPlay), `${playAfter} ms: ${hungPlay}`);
    record('Unreachable', 'still nothing started', startedCount(ctx) === 0, JSON.stringify(net.starts));
    await shot(page, 'node-availability-unreachable-hang');

    // The API is back: the next click works (the start guard was released).
    net.definition = 'real';
    await clickRun(page);
    const started = await waitFor(() => net.fullStarts().length === 1, 30000, 150);
    record('Unreachable', 'after the outage a later Run click starts normally', started);
    await waitUnlocked(page, 120000);
    await clickPlay(page, 'a');
    record('Unreachable', 'and a later Play click starts normally', await waitFor(() => net.partialStarts().length === 1, 30000, 150));
    await waitUnlocked(page, 120000);
  } catch (e) { await shot(page, 'node-availability-unreachable-failure').catch(() => undefined); throw e; } finally { await close(ctx); }

  // Opening the workflow while the lookups are down: the saved definitions are used and a non-blocking warning shows.
  const downNet = makeNet();
  downNet.definition = 'fail';
  downNet.availability = 'fail';
  const down = await openEditor(writeWorkflow('unreachable-open.cwf', simple('unreachable-open')), downNet, { allow: OUTAGE });
  try {
    const warned = await waitToast(down.page, /could not be refreshed/i, 20000);
    record('Unreachable', 'opening with the lookup down shows a warning that the saved definitions are used', /saved/i.test(warned ?? ''), warned);
    const all = await toasts(down.page);
    record('Unreachable', 'the workflow still opens (nodes on the canvas, no "Unable to open" error)', (await canvasNodes(down.page)).length === 2 && !all.some((t) => /Unable to open/i.test(t)), all.join(' | '));
    await shot(down.page, 'node-availability-unreachable-open');
  } finally { await close(down); }
}

// ------------------------------------------------------------------------------------------------ guard
/** The nodes of a start request body (the workflow itself). */
const startNodes = (start) => start?.body?.nodes ?? start?.body?.workflow?.nodes ?? [];

/**
 * Drops a palette node and clicks it. A node that was dropped and never touched has no `selected` flag, and the start request then carries a node
 * the API server cannot read (400 "Failed to read request": its model requires `selected`); that is reported separately in the run notes, so the
 * scenario selects the node like a user who works with it would.
 */
async function dropAndSelect(page, label, x, y) {
  const before = new Set((await canvasNodes(page)).map((n) => n.id));
  await dragFromPalette(page, label, x, y);
  await sleep(300);
  const added = (await canvasNodes(page)).find((n) => !before.has(n.id));
  if (added) { await page.mouse.click(added.cx, added.cy - 20); await sleep(300); }
}

async function guard() {
  const net = makeNet();
  const ctx = await openEditor(writeWorkflow('guard.cwf', simple('guard')), net);
  const { page } = ctx;
  const settle = async () => { await waitUnlocked(page, 120000); await sleep(800); };
  page.on('response', async (r) => { if (/\/api\/v1\/workflow(\/partial)?$/.test(r.url()) && r.status() >= 400) console.log('DEBUG start', r.status(), net.starts.length, (fs.writeFileSync(`${process.env.SHOT_DIR}/debug-start-${net.starts.length}.json`, JSON.stringify(net.starts.at(-1)?.body, null, 1)), 'saved'), JSON.stringify(net.starts.at(-1)?.body?.nodes?.map((n) => n.id))); });
  try {
    await waitBanner(page, false, 3000);
    net.definitionDelayMs = 2000;
    const runBox = await rectOf(page, testId('run-workflow-button'));

    // Double click on Run.
    await page.mouse.click(runBox.x + runBox.w / 2, runBox.y + runBox.h / 2, { count: 2 });
    await sleep(6000);
    await settle();
    record('Guard', 'a double click on Run sends exactly one start request', net.fullStarts().length === 1 && net.partialStarts().length === 0, JSON.stringify(net.starts.map((s) => s.path)));
    const baselineNodeA = startNodes(net.fullStarts()[0]).find((n) => n.id === 'a');

    // Run and Play in one tick, both orders.
    for (const order of ['run-first', 'play-first']) {
      const before = net.starts.length;
      if (!(await control(page, 'play', 'a')) && (await control(page, 'reset', 'a'))) { await (await control(page, 'reset', 'a')).click(); await sleep(400); }
      await control(page, 'play', 'a');
      const selectors = order === 'run-first' ? [testId('run-workflow-button'), testId('node-play-button-a')] : [testId('node-play-button-a'), testId('run-workflow-button')];
      await clickInOneTick(page, selectors);
      await sleep(6000);
      await settle();
      record('Guard', `Run and Play clicked together (${order}) send exactly one start request`, net.starts.length === before + 1, JSON.stringify(net.starts.slice(before).map((s) => s.path)));
    }

    // An edit made while the lookup is pending.
    net.definitionDelayMs = 3500;
    const before = net.starts.length;
    const a = (await canvasNodes(page)).find((n) => n.id === 'a');
    await clickRun(page);
    await drag(page, { x: a.cx, y: a.cy + 20 }, { x: a.cx, y: a.cy + 140 });
    const moved = (await canvasNodes(page)).find((n) => n.id === 'a');
    const sent = await waitFor(() => net.starts.length === before + 1, 20000, 150);
    await sleep(1500);
    const after = (await canvasNodes(page)).find((n) => n.id === 'a');
    const sentNodeA = startNodes(net.starts[before]).find((n) => n.id === 'a');
    record('Guard', 'a node moved while the lookup is pending: the run starts, the node stays where it was moved',
      sent && moved.y > a.y + 50 && Math.abs(after.y - moved.y) < 2, `y ${a.y} -> ${moved.y} -> ${after.y}`);
    record('Guard', 'and the start request carries the moved position', !!sentNodeA && !!baselineNodeA && sentNodeA.position.y > baselineNodeA.position.y + 20, `request y ${baselineNodeA?.position?.y} -> ${sentNodeA?.position?.y}`);
    await shot(page, 'node-availability-guard-moved');
    await settle();

    // Another node of a type that was already looked up (Create Table), added while the lookup is pending.
    await openPalette(page);
    const tableRow = await page.evaluateHandle(() => [...document.querySelectorAll('.theia-TreeNode')].find((e) => e.innerText.trim() === 'Create Table'));
    if (!tableRow.asElement()) {
      const category = await page.evaluateHandle(() => [...document.querySelectorAll('.theia-TreeNode')].find((e) => e.innerText.trim() === 'Table & Data Structures'));
      const box = await category.asElement().boundingBox();
      await page.mouse.click(box.x + 40, box.y + 8);
      await sleep(1000);
    }
    const nodesBefore = (await canvasNodes(page)).length;
    const pane = await rectOf(page, '.react-flow__pane');
    const startsBefore = net.starts.length;
    net.definitionDelayMs = 4500;
    await clickRun(page);
    await dropAndSelect(page, 'Create Table', pane.x + 200, pane.y + pane.h - 150);
    const addedCount = (await canvasNodes(page)).length;
    const startedSame = await waitFor(() => net.starts.length === startsBefore + 1, 25000, 150);
    record('Guard', 'a node of an already looked-up type added while the lookup is pending: the run still starts',
      addedCount === nodesBefore + 1 && startedSame && !(await toasts(page)).some((t) => /changed while it was being prepared/.test(t)), `nodes ${nodesBefore} -> ${addedCount}; starts ${JSON.stringify(net.starts.slice(startsBefore).map((s) => s.path))}`);
    await shot(page, 'node-availability-guard-same-type');
    await settle();

    // A node of a type that was never looked up (the Loop), added while the lookup is pending: refused once, then it starts.
    const startsBeforeNew = net.starts.length;
    const nodesBeforeNew = (await canvasNodes(page)).length;
    if (!(await page.evaluate(() => [...document.querySelectorAll('.theia-TreeNode')].some((e) => e.innerText.trim() === 'Loop')))) {
      const flow = await page.evaluateHandle(() => [...document.querySelectorAll('.theia-TreeNode')].find((e) => e.innerText.trim() === 'Flow Control'));
      const box = await flow.asElement()?.boundingBox();
      if (box) { await page.mouse.click(box.x + 40, box.y + 8); await sleep(1000); }
    }
    net.definitionDelayMs = 4500;
    await clickRun(page);
    await dropAndSelect(page, 'Loop', pane.x + 120, pane.y + pane.h - 300);
    const refused = await waitToast(page, /Could not start the workflow\./, 20000);
    const nodesAfterNew = (await canvasNodes(page)).length;
    record('Guard', 'a node of a new type added while the lookup is pending refuses the start with the changed-while-preparing message',
      refused?.includes('Could not start the workflow. The workflow changed while it was being prepared. Try again.') && net.starts.length === startsBeforeNew && nodesAfterNew > nodesBeforeNew, `${refused} | nodes ${nodesBeforeNew} -> ${nodesAfterNew}`);
    await shot(page, 'node-availability-guard-new-type');
    net.definitionDelayMs = 0;
    await sleep(500);
    await clickRun(page);
    const second = await waitFor(() => net.starts.length === startsBeforeNew + 1, 30000, 150);
    record('Guard', 'the second attempt starts normally and the start carries the added node', second && startNodes(net.starts[startsBeforeNew]).some((n) => n.type === 'Loop'), JSON.stringify(net.starts.slice(startsBeforeNew).map((s) => [s.path, startNodes(s).length])));
    await settle();
  } catch (e) { await shot(page, 'node-availability-guard-failure').catch(() => undefined); throw e; } finally { await close(ctx); }
}

// ------------------------------------------------------------------------------------------------ badid
async function badid() {
  const net = makeNet();
  const wf = workflowOf({ ...base('badid'), nodes: [seedNode(), unregisteredNode('bad', 300, 60, { title: 'Broken Node', model: '..' })], edges: [edge('seed', 'data', 'bad', 'data')] });
  const ctx = await openEditor(writeWorkflow('badid.cwf', wf), net, { allow: [/^http 4\d\d POST \S*\/node-explorer\/nodes\/availability/] });
  const { page } = ctx;
  try {
    await sleep(2000);
    await clickRun(page);
    const refused = await waitToast(page, /Could not start the workflow\./, 15000);
    record('Bad id', 'Run names the node as not registered', refused?.includes('Could not start the workflow. Broken Node (..) is not registered and cannot run. Register it again, then try again.') ?? false, refused);
    const all = (await toasts(page)).join(' | ');
    record('Bad id', 'the message never claims the API server could not be reached', !/could not be reached/i.test(all), all);
    record('Bad id', 'no request for a node definition named ".." was sent, and nothing was started',
      !net.nodeRequests.some((r) => /\/nodes\/(\.\.|%2e%2e)(\/|$)/i.test(r) || /\/node-explorer\/?$/.test(r)) && startedCount(ctx) === 0, net.nodeRequests.join(' | '));
    await shot(page, 'node-availability-badid');
  } catch (e) { await shot(page, 'node-availability-badid-failure').catch(() => undefined); throw e; } finally { await close(ctx); }
}

// ------------------------------------------------------------------------------------------------ schema
const STALE_LABEL = 'Stale Column Label';
const FRESH_LABEL = 'Registry Column Label';
const labelOf = (definition, label) => { definition.propertiesSchema.properties.valueCol.title = label; return definition; };

const dialogText = (page) => page.evaluate(() => [...document.querySelectorAll('.MuiDialog-root')].map((e) => e.innerText).join('\n'));
async function openNodeDialog(page, id) {
  const n = (await canvasNodes(page)).find((x) => x.id === id);
  await dblclick(page, n.cx, n.cy + 10);
  await waitFor(async () => /Value Column|Column Label/.test(await dialogText(page)), 10000, 200);
  return dialogText(page);
}

async function schema() {
  const stale = simple('schema');
  stale.nodes.find((n) => n.id === 'a').data.propertiesSchema.properties.valueCol.title = STALE_LABEL;
  const file = writeWorkflow('schema.cwf', stale);
  const bytes = fs.readFileSync(filePath(file), 'utf8');

  // The registry's real definition replaces the stale saved one when the workflow opens.
  const net = makeNet();
  const real = await openEditor(file, net);
  try {
    await waitFor(() => net.answered >= 2, 20000, 150);
    await sleep(1500);
    const dialog = await openNodeDialog(real.page, 'a');
    record('Schema', 'a saved definition older than the registry\'s is refreshed on open: the node dialog shows the registry\'s label, not the saved one', dialog.includes('Value Column') && !dialog.includes(STALE_LABEL), dialog.slice(0, 200).replace(/\s+/g, ' '));
    await shot(real.page, 'node-availability-schema-real');
    await real.page.keyboard.press('Escape');
    await sleep(500);
    record('Schema', 'the refresh alone wrote nothing to disk', fs.readFileSync(filePath(file), 'utf8') === bytes);
  } finally { await close(real); }

  // The registry's answer is rewritten: the dialog and the start requests carry exactly that one.
  const fresh = makeNet();
  fresh.definitionOverride[SCORE_MODEL] = (definition) => labelOf(definition, FRESH_LABEL);
  const ctx = await openEditor(file, fresh);
  const { page } = ctx;
  try {
    await waitFor(() => fresh.answered >= 2, 20000, 150);
    await sleep(1500);
    const dialog = await openNodeDialog(page, 'a');
    record('Schema', 'the dialog shows the label of the registry\'s (rewritten) answer', dialog.includes(FRESH_LABEL) && !dialog.includes(STALE_LABEL), dialog.slice(0, 200).replace(/\s+/g, ' '));
    await page.keyboard.press('Escape');
    await sleep(500);
    await clickRun(page);
    const runStarted = await waitFor(() => fresh.fullStarts().length === 1, 30000, 150);
    const runLabel = startNodes(fresh.fullStarts()[0]).find((n) => n.id === 'a')?.data?.propertiesSchema?.properties?.valueCol?.title;
    record('Schema', 'Run sends the refreshed definition', runStarted && runLabel === FRESH_LABEL, String(runLabel));
    await waitUnlocked(page, 120000);
    fresh.definitionOverride[SCORE_MODEL] = (definition) => labelOf(definition, `${FRESH_LABEL} 2`);
    await clickPlay(page, 'a');
    const playStarted = await waitFor(() => fresh.partialStarts().length === 1, 30000, 150);
    const playLabel = startNodes(fresh.partialStarts()[0]).find((n) => n.id === 'a')?.data?.propertiesSchema?.properties?.valueCol?.title;
    record('Schema', 'Play looks the definition up again and sends the newest one', playStarted && playLabel === `${FRESH_LABEL} 2`, String(playLabel));
    await waitUnlocked(page, 120000);
    await shot(page, 'node-availability-schema-start');
  } catch (e) { await shot(page, 'node-availability-schema-failure').catch(() => undefined); throw e; } finally { await close(ctx); }
}

// ------------------------------------------------------------------------------------------------ open (background refresh)
const toastRecords = (page) => page.evaluate(() => window.__probe.toasts.slice());
const REFRESH_WARNING = /could not be refreshed/i;

async function open() {
  const stale = simple('open');
  stale.nodes.find((n) => n.id === 'a').data.propertiesSchema.properties.valueCol.title = STALE_LABEL;

  // The saved workflow is on the canvas at once, however long the registry takes; the answers merge in later.
  const file = writeWorkflow('open.cwf', stale);
  const net = makeNet();
  net.hold = true; // the node lookups wait until released (a lookup older than 5 s is given up, so release within a few seconds)
  net.availabilityDelayMs = 10000;
  net.statuses[SCORE_MODEL] = 'EXPIRED';
  const ctx = await openEditor(file, net, { settle: 0 });
  const { page } = ctx;
  try {
    const nodesNow = (await canvasNodes(page)).length;
    record('Open', 'with the node lookups and the availability check held for 10 s the workflow is on the canvas at once',
      nodesNow === 2 && net.answered === 0 && net.availabilityAnswered === 0 && net.definitionCalls.length > 0, `nodes ${nodesNow}; definition requests ${net.definitionCalls.length} (answered ${net.answered}); availability answered ${net.availabilityAnswered}`);
    record('Open', 'no banner and no warning while the answers are pending', !(await exists(page, testId('unavailable-nodes-banner'))) && !(await toasts(page)).some((t) => REFRESH_WARNING.test(t)));
    await shot(page, 'node-availability-open-pending');
    // Edit before the answers: move a node.
    const a = (await canvasNodes(page)).find((n) => n.id === 'a');
    await drag(page, { x: a.cx, y: a.cy + 20 }, { x: a.cx, y: a.cy + 140 });
    const moved = (await canvasNodes(page)).find((n) => n.id === 'a');
    const seedBefore = (await canvasNodes(page)).find((n) => n.id === 'seed');
    record('Open', 'a node can be dragged before the answers arrive', moved.y > a.y + 50 && net.answered === 0, `y ${a.y} -> ${moved.y}`);
    record('Open', 'the move marks the document modified', await waitFor(() => isDirty(page), 5000, 150));
    const dirtyBeforeAnswers = await isDirty(page);
    net.releaseAll();
    // The answers arrive.
    const arrived = await waitFor(() => net.answered >= 2 && net.availabilityAnswered >= 1, 30000, 200);
    await sleep(1500);
    record('Open', 'the definitions and the availability answers arrived (about 10 s after they were asked)', arrived);
    record('Open', 'the banner and the offline icon appear when the availability answer arrives', await waitBanner(page, true, 8000) && (await offlineIcons(page)).join() === 'a', (await offlineIcons(page)).join());
    const seedAfter = (await canvasNodes(page)).find((n) => n.id === 'seed');
    const after = (await canvasNodes(page)).find((n) => n.id === 'a');
    // The banner pushes the canvas down, so compare against the seed node.
    record('Open', 'the edit made before the answers is still there (same position relative to the other node) and the document is still modified', Math.abs((after.y - seedAfter.y) - (moved.y - seedBefore.y)) < 2 && dirtyBeforeAnswers && await isDirty(page), `dy ${moved.y - seedBefore.y} -> ${after.y - seedAfter.y}`);
    const dialog = await openNodeDialog(page, 'a');
    record('Open', 'the node now has the registry\'s definition (dialog label), not the saved one', dialog.includes('Value Column') && !dialog.includes(STALE_LABEL), dialog.slice(0, 160).replace(/\s+/g, ' '));
    await page.keyboard.press('Escape');
    await shot(page, 'node-availability-open-arrived');
  } catch (e) { await shot(page, 'node-availability-open-failure').catch(() => undefined); throw e; } finally { await close(ctx); }

  // A refresh that changes a definition does not mark a clean document modified and writes nothing.
  const cleanFile = writeWorkflow('open-clean.cwf', stale);
  const cleanNet = makeNet();
  cleanNet.hold = true;
  const clean = await openEditor(cleanFile, cleanNet, { settle: 0 });
  try {
    record('Open', 'setup: saved once so the document is clean while the lookups are pending', await startClean(clean.page) && cleanNet.answered === 0);
    const saved = fs.readFileSync(filePath(cleanFile), 'utf8');
    cleanNet.releaseAll();
    await waitFor(() => cleanNet.answered >= 2, 30000, 200);
    await sleep(2500);
    const dirtyBeforeDialog = await isDirty(clean.page);
    const dialog = await openNodeDialog(clean.page, 'a');
    record('Open', 'the definition did change (dialog shows the registry\'s label) ...', dialog.includes('Value Column') && !dialog.includes(STALE_LABEL), dialog.slice(0, 160).replace(/\s+/g, ' '));
    await clean.page.keyboard.press('Escape');
    await sleep(800);
    const dirtyAfter = await isDirty(clean.page);
    const diskSame = fs.readFileSync(filePath(cleanFile), 'utf8') === saved;
    record('Open', '... and the tab shows no modified dot and the file on disk is unchanged', !dirtyBeforeDialog && diskSame, `modified dot after the refresh ${dirtyBeforeDialog}, after opening/closing the dialog ${dirtyAfter}; file unchanged ${diskSame}`);
    await shot(clean.page, 'node-availability-open-clean');
  } catch (e) { await shot(clean.page, 'node-availability-open-clean-failure').catch(() => undefined); throw e; } finally { await close(clean); }

  // Lookups that never answer: the workflow is there at once, the warning follows about 5 s after the requests started.
  const hangNet = makeNet();
  hangNet.definition = 'hang';
  hangNet.holdMs = 9000;
  const hung = await openEditor(writeWorkflow('open-hang.cwf', simple('open-hang')), hangNet, { allow: OUTAGE });
  try {
    const startedAt = hangNet.definitionCalls[0]?.at;
    record('Open', 'lookups that never answer do not hold the open: the nodes are on the canvas and the nodes can be used', (await canvasNodes(hung.page)).length === 2 && !!startedAt);
    const warned = await waitFor(async () => (await toastRecords(hung.page)).find((t) => REFRESH_WARNING.test(t.text)), 20000, 200);
    record('Open', 'a non-blocking warning follows once a lookup is over 5 s old, counted from its start', !!warned && warned.t - startedAt >= 4500 && warned.t - startedAt <= 9000, `warning ${warned ? warned.t - startedAt : 'never'} ms after the first lookup started: ${warned?.text}`);
    await shot(hung.page, 'node-availability-open-hang');
  } finally { await close(hung); }
}

// ------------------------------------------------------------------------------------------------ queue, run joins, tab close
/** `seed` -> `a` plus ten more nodes of ten other registered types and a second `a` type node: 12 distinct types, 13 nodes. */
async function manyTypes(label) {
  const found = await api('GET', '/api/v1/node-explorer/search?query=a');
  const ids = [...new Set((found.json ?? []).flatMap(function walk(c) { return [...(c.nodeInfo ? [c.id] : []), ...(c.children ?? []).flatMap(walk)]; }))]
    .filter((id) => id !== LOOP_NODE_MODEL && id !== SCORE_MODEL && id !== templates.CreateTableNodeModel.nodeModel).slice(0, 10);
  if (ids.length < 10) throw new Error(`the node registry lists only ${ids.length} other node types (need 10)`);
  const others = ids.map((model, i) => {
    const n = scoreNode(`t${i}`, 600 + (i % 5) * 260, 60 + Math.floor(i / 5) * 160);
    Object.assign(n.data, { id: model, nodeModel: model, title: model.split('.').pop().replace('NodeModel', '') });
    return n;
  });
  const twin = scoreNode('twin', 300, 400);
  return workflowOf({ ...base(label), nodes: [seedNode(), scoreNode('a', 300), twin, ...others], edges: [edge('seed', 'data', 'a', 'data')] });
}
const TYPE_COUNT = 12;
const FOUR = 4;

async function queue() {
  const net = makeNet();
  net.hold = true;
  const ctx = await openEditor(writeWorkflow('queue.cwf', await manyTypes('queue')), net, { settle: 0 });
  const { page } = ctx;
  try {
    // A lookup is given up 5 s after it started, which frees its queue slot; so the held phase has to stay well under 5 s.
    const t0 = Date.now();
    record('Queue', 'the workflow with 13 nodes of 12 types is on the canvas while every lookup is held', (await canvasNodes(page)).length === 13, String((await canvasNodes(page)).length));
    const reached = await waitFor(() => net.inFlight === FOUR, 3000, 50);
    await sleep(500);
    const heldFor = Date.now() - net.definitionCalls[0].at;
    record('Queue', 'exactly 4 definition requests are in flight while all are held, no more', reached && net.inFlight === FOUR && net.definitionCalls.length === FOUR && net.maxInFlight === FOUR && heldFor < 4500, `in flight ${net.inFlight}, sent ${net.definitionCalls.length}, max ${net.maxInFlight}, held for ${heldFor} ms`);
    const a = (await canvasNodes(page)).find((n) => n.id === 'a');
    await drag(page, { x: a.cx, y: a.cy + 20 }, { x: a.cx + 30, y: a.cy + 90 });
    record('Queue', 'the held lookups do not block the editor (a node is dragged)', (await canvasNodes(page)).find((n) => n.id === 'a').y > a.y + 30);
    await shot(page, 'node-availability-queue-held');
    net.releaseOne();
    const fifth = await waitFor(() => net.definitionCalls.length === FOUR + 1, 3000, 50);
    await sleep(300);
    record('Queue', 'releasing one held request starts exactly the next waiting one', fifth && net.definitionCalls.length === FOUR + 1, `sent ${net.definitionCalls.length}; ${Date.now() - t0} ms in`);
    net.definitionDelayMs = 300;
    net.releaseAll();
    await waitFor(() => net.answered === TYPE_COUNT, 20000, 100);
    const ids = Object.keys(net.perId);
    record('Queue', 'each of the 12 node types was asked exactly once (the twin node shares its type\'s request)', ids.length === TYPE_COUNT && ids.every((id) => net.perId[id] === 1), JSON.stringify(net.perId));
    record('Queue', 'never more than 4 definition requests at the same time', net.maxInFlight <= FOUR, `max ${net.maxInFlight}`);
  } catch (e) { await shot(page, 'node-availability-queue-failure').catch(() => undefined); throw e; } finally { net.releaseAll(); await close(ctx); }
}

const PLATFORM_MAY_REJECT_MANY = [/^http 4\d\d POST \S*\/workflow(\/partial)?$/, /StartWorkflowError: Invalid workflow/]; // the many-type test workflows carry template properties the platform's schema check may reject: the request is still sent
const never = (net) => net.maxActivePerId === 1; // no node type was ever asked twice at the same time (a type already answered may be asked again by the Run)

async function runjoin() {
  // Run, with the lookups slow (3 waves of 2.5 s, longer than the 5 s limit in total): joins the running lookups, no repeated request, not refused.
  const slow = makeNet();
  slow.definitionDelayMs = 2500;
  const run = await openEditor(writeWorkflow('runjoin.cwf', await manyTypes('runjoin')), slow, { allow: PLATFORM_MAY_REJECT_MANY });
  try {
    const firstAt = slow.definitionCalls[0]?.at ?? Date.now();
    await clickRun(run.page);
    const started = await waitFor(() => slow.fullStarts().length === 1, 60000, 150);
    const startedAfter = started ? slow.fullStarts()[0].at - firstAt : -1;
    const all = (await toasts(run.page)).join(' | ');
    record('Run joins', 'Run pressed while the background lookups are running is sent once they are answered, not refused for the long queue wait', started && startedAfter > 5500 && !/could not be reached/.test(all) && !/Could not start the workflow\. The current definition/.test(all), `start ${startedAfter} ms after the first lookup; toasts: ${all.slice(0, 200)}`);
    record('Run joins', 'no node type was asked twice at the same time (the Run joined the in-flight and waiting requests)', Object.keys(slow.perId).length === TYPE_COUNT && never(slow), `max concurrent per type ${slow.maxActivePerId}; ${JSON.stringify(slow.perId)}`);
    await shot(run.page, 'node-availability-runjoin-run');
  } catch (e) { await shot(run.page, 'node-availability-runjoin-run-failure').catch(() => undefined); throw e; } finally { await close(run); }

  // Play joins the same way.
  const slowPlay = makeNet();
  slowPlay.definitionDelayMs = 2500;
  const play = await openEditor(writeWorkflow('runjoin-play.cwf', await manyTypes('runjoin-play')), slowPlay, { allow: PLATFORM_MAY_REJECT_MANY });
  try {
    await clickPlay(play.page, 'a');
    const started = await waitFor(() => slowPlay.partialStarts().length === 1, 60000, 150);
    const all = (await toasts(play.page)).join(' | ');
    record('Run joins', 'Play pressed while the background lookups are running is sent once they are answered and joins them', started && !/could not be reached/.test(all) && Object.keys(slowPlay.perId).length === TYPE_COUNT && never(slowPlay), `max concurrent per type ${slowPlay.maxActivePerId}; ${JSON.stringify(slowPlay.perId)}; toasts: ${all.slice(0, 200)}`);
  } catch (e) { await shot(play.page, 'node-availability-runjoin-play-failure').catch(() => undefined); throw e; } finally { await close(play); }

  // A lookup that has been running for more than 5 s (counted from its start) refuses Run with the "could not be reached" message.
  const hang = makeNet();
  hang.definition = 'hang';
  hang.holdMs = 12000;
  const hung = await openEditor(writeWorkflow('runjoin-hang.cwf', await manyTypes('runjoin-hang')), hang, { allow: [...OUTAGE, ...PLATFORM_MAY_REJECT_MANY] });
  try {
    const firstAt = hang.definitionCalls[0]?.at ?? Date.now();
    await clickRun(hung.page);
    const refused = await waitToast(hung.page, /Could not start the workflow\. The current definition of .+ could not be loaded because the API server could not be reached/, 20000);
    const refusedAt = (await toastRecords(hung.page)).find((t) => /Could not start the workflow\./.test(t.text))?.t ?? 0;
    record('Run joins', 'hung lookups refuse Run with the "could not be reached" message once the queue has given every lookup up (each 5 s after its own start, 4 at a time)', !!refused && refusedAt - firstAt >= 13000 && refusedAt - firstAt <= 35000, `${refusedAt - firstAt} ms after the first lookup started: ${refused?.slice(0, 120)}`);
    record('Run joins', 'nothing was started', hang.starts.length === 0);
    await shot(hung.page, 'node-availability-runjoin-unreachable');
  } catch (e) { await shot(hung.page, 'node-availability-runjoin-hang-failure').catch(() => undefined); throw e; } finally { await close(hung); }
}

async function closeEditorTab(page) {
  const at = await page.evaluate(() => {
    const tab = [...document.querySelectorAll('.lm-TabBar-tab')].find((t) => /\.cwf/.test(t.innerText));
    const r = tab?.querySelector('.lm-TabBar-tabCloseIcon')?.getBoundingClientRect();
    return r && { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  });
  if (!at) throw new Error('no workflow tab with a close icon');
  await page.mouse.move(at.x, at.y, { steps: 2 });
  await page.mouse.click(at.x, at.y);
  await sleep(500);
  const dialogButton = await page.evaluateHandle(() => [...document.querySelectorAll('button')].find((b) => /don.t save/i.test(b.innerText)));
  if (dialogButton.asElement()) { await dialogButton.asElement().click(); await sleep(500); }
}

async function tabclose() {
  const net = makeNet();
  net.hold = true;
  const ctx = await openEditor(writeWorkflow('tabclose.cwf', await manyTypes('tabclose')), net, { settle: 0 });
  const { page } = ctx;
  try {
    record('Tab close', 'setup: 4 lookups are in flight and 8 are waiting in the queue', await waitFor(() => net.inFlight === FOUR, 15000, 100) && net.definitionCalls.length === FOUR);
    await closeEditorTab(page);
    const closed = await waitFor(async () => (await canvasNodes(page)).length === 0, 10000, 200);
    record('Tab close', 'the editor tab closed', closed);
    net.releaseAll();
    await sleep(6000);
    record('Tab close', 'after the tab is closed and the held requests answered, no further definition request starts', net.definitionCalls.length === FOUR, `requests ${net.definitionCalls.length}`);
    record('Tab close', 'no warning is shown for the closed editor', !(await toasts(page)).some((t) => REFRESH_WARNING.test(t)), (await toasts(page)).join(' | '));
    await shot(page, 'node-availability-tabclose');
  } catch (e) { await shot(page, 'node-availability-tabclose-failure').catch(() => undefined); throw e; } finally { net.releaseAll(); await close(ctx); }
}

// ------------------------------------------------------------------------------------------------ selected
async function selected() {
  // A node dropped from the palette and never clicked carries no `selected` flag; every request the editor sends must still be readable.
  const net = makeNet();
  const ctx = await openEditor(writeWorkflow('selected.cwf', simple('selected')), net);
  const { page } = ctx;
  try {
    await openPalette(page);
    const tableRow = await page.evaluateHandle(() => [...document.querySelectorAll('.theia-TreeNode')].find((e) => e.innerText.trim() === 'Create Table'));
    if (!tableRow.asElement()) {
      const category = await page.evaluateHandle(() => [...document.querySelectorAll('.theia-TreeNode')].find((e) => e.innerText.trim() === 'Table & Data Structures'));
      const box = await category.asElement().boundingBox();
      await page.mouse.click(box.x + 40, box.y + 8);
      await sleep(1000);
    }
    const pane = await rectOf(page, '.react-flow__pane');
    await dragFromPalette(page, 'Create Table', pane.x + 200, pane.y + pane.h - 150);
    const nodes = await canvasNodes(page);
    record('Selected', 'setup: a Create Table node was dropped from the palette (and is never clicked)', nodes.length === 3, String(nodes.length));

    await clickRun(page);
    const started = await waitFor(() => net.fullStarts().length === 1, 30000, 150);
    const sent = startNodes(net.fullStarts()[0]);
    const response = await waitFor(() => net.responses.find((r) => r.url === '/workflow'), 10000, 100);
    record('Selected', 'Run with the untouched dropped node starts: the request is accepted (no 400) and every node carries `selected`', started && response?.status === 200 && sent.length === 3 && sent.every((n) => typeof n.selected === 'boolean'), `status ${response?.status}; selected ${JSON.stringify(sent.map((n) => [n.id, n.selected]))}; toasts ${(await toasts(page)).join(' | ').slice(0, 150)}`);
    await waitUnlocked(page, 120000);
    await sleep(800);

    await clickPlay(page, 'a');
    const playStarted = await waitFor(() => net.partialStarts().length === 1, 30000, 150);
    const playResponse = await waitFor(() => net.responses.find((r) => r.url === '/workflow/partial'), 10000, 100);
    record('Selected', 'Play on another node with the untouched dropped node in the workflow starts (no 400)', playStarted && playResponse?.status === 200, `status ${playResponse?.status}`);
    await shot(page, 'node-availability-selected');
    await waitUnlocked(page, 120000);
  } catch (e) { await shot(page, 'node-availability-selected-failure').catch(() => undefined); throw e; } finally { await close(ctx); }

  // The same for the requests the Loop condition dialog makes (validate, flow variables).
  const loopNet = makeNet();
  const loop = await openEditor(writeWorkflow('selected-loop.cwf', await longRunning('selected-loop')), loopNet);
  try {
    await openPalette(loop.page);
    const row = await loop.page.evaluateHandle(() => [...document.querySelectorAll('.theia-TreeNode')].find((e) => e.innerText.trim() === 'Create Table'));
    if (!row.asElement()) {
      const category = await loop.page.evaluateHandle(() => [...document.querySelectorAll('.theia-TreeNode')].find((e) => e.innerText.trim() === 'Table & Data Structures'));
      const box = await category.asElement().boundingBox();
      await loop.page.mouse.click(box.x + 40, box.y + 8);
      await sleep(1000);
    }
    const pane = await rectOf(loop.page, '.react-flow__pane');
    const before = (await canvasNodes(loop.page)).length;
    await dragFromPalette(loop.page, 'Create Table', pane.x + 150, pane.y + pane.h - 120);
    record('Selected', 'setup: a Create Table node was dropped next to the Loop (never clicked)', (await canvasNodes(loop.page)).length === before + 1);
    await loop.page.waitForSelector(testId('loop-settings-button'), { timeout: 20000 });
    await loop.page.evaluate(() => document.querySelector('[data-testid="loop-settings-button"]').click());
    await sleep(6000);
    const validate = loopNet.responses.filter((r) => /workflow\/validate/.test(r.url));
    const flow = loopNet.responses.filter((r) => /flow-variables/.test(r.url));
    record('Selected', 'the Loop condition dialog\'s validate request is answered without a 4xx', validate.length > 0 && validate.every((r) => r.status < 400), JSON.stringify(validate));
    record('Selected', 'the Loop condition dialog\'s flow-variables request is answered without a 4xx', flow.length > 0 && flow.every((r) => r.status < 400), JSON.stringify(flow));
    await shot(loop.page, 'node-availability-selected-loop-dialog');
  } catch (e) { await shot(loop.page, 'node-availability-selected-loop-failure').catch(() => undefined); throw e; } finally { await close(loop); }
}

/**
 * Theia saves a dirty editor on its own after about a second (files.autoSave defaults to afterDelay in the browser), and the editor
 * marks a freshly opened file dirty. Scenarios that check what is on disk, or that the document is modified, switch it off for their
 * run. The preference lives in the workbench's user settings, so it is put back (unset) afterwards for the other suites.
 */
async function setAutoSave(value) {
  const { browser, page } = await launch({});
  try {
    await page.goto(process.env.WORKBENCH_URL ?? 'http://127.0.0.1:3002', { waitUntil: 'networkidle2', timeout: 90000 });
    await waitFor(() => page.evaluate(() => !!window.theia?.container), 30000, 300);
    await sleep(3000);
    return await page.evaluate(async (v) => {
      const container = window.theia.container;
      const keys = [];
      container._bindingDictionary.traverse((key) => keys.push(key));
      const key = keys.find((k) => typeof k === 'symbol' && k.description === 'PreferenceService');
      if (!key) return 'no PreferenceService';
      const preferences = container.get(key);
      await preferences.set('files.autoSave', v, 1);
      return String(preferences.get('files.autoSave'));
    }, value);
  } finally { await browser.close().catch(() => {}); }
}
const withoutAutoSave = (scenario) => async () => {
  await setAutoSave('off');
  try { await scenario(); } finally { await setAutoSave(undefined).catch(() => {}); }
};

await runScenarios('node-availability', [
  { name: 'banner', run: banner },
  { name: 'icons', run: icons },
  { name: 'refresh', run: refresh },
  { name: 'block', run: block },
  { name: 'unreachable', run: unreachable },
  { name: 'guard', run: guard },
  { name: 'badid', run: badid },
  { name: 'schema', run: withoutAutoSave(schema) },
  { name: 'open', run: withoutAutoSave(open) },
  { name: 'queue', run: queue },
  { name: 'runjoin', run: runjoin },
  { name: 'tabclose', run: tabclose },
  { name: 'selected', run: selected },
]);
finishSuite('node-availability');
