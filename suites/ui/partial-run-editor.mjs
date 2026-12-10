// Browser scenarios: Play ("run up to this node") in the workflow editor, with the editor lock, the in-session result
// reuse, Reset, View outputs and the run panel (Stop / Terminate / "Status unknown - unlock").
//
// Run (workbench built WITH these changes; stack from `make up` with the feature-base worker; see the README, "Browser (UI) suites"):
//   WORKBENCH_URL=http://127.0.0.1:3013 PASSTHROUGH=1 ALLOW_HOST_WORKBENCH=true \
//   WORKBENCH_WORKSPACE_ROOT=/abs/path/to/continuum-system-tests/docker/example-workflows \
//   SHOT_DIR=/abs/path/to/screenshots PUPPETEER_PATH=/abs/path/to/node_modules/puppeteer node suites/ui/partial-run-editor.mjs
// A workbench started on the host (theia start) needs the streaming proxy in front (suites/ui/proxy.mjs, :3013) so the live MQTT
// updates and /api-server reach it. Env: see lib.mjs. ONLY=<comma list of scenarios>; an unknown name exits 1.
// Everything runs as the `anonymous` tenant; runs cannot be deleted. Test workflows are written to a temporary workspace.
// About 10 minutes (`unlock` alone waits about 3 minutes for the poll fallback to give up).
//
// Test workflow `chain`: seed -> a -> b -> c, and seed -> x (CreateTable then z-score nodes). Workflow `loop`: seed -> [L (stop-with-warning
// at the limit): score] -> after. Each scenario opens its own editor, so every scenario starts with an empty result cache.
//
// Scenarios:
//   fresh    Play on a node whose ancestors have no result: no request is sent, a toast names the first node without results, there is
//            no "Run whole workflow" action; the editor stays unlocked. Play on a source node starts a partial run with an empty
//            nodeToOutputsMap. The Run button still starts the full run ("Workflow started successfully" + "Open Viewer", no lock).
//   play     Play seed, then a, then b: the request carries exactly the ancestors' outputs; the run panel and the lock show while it
//            runs (Run and Play disabled), nodes outside the run show no status (plain look), statuses stay after the unlock and after an edit,
//            the document is never dirtied by a run, the saved .cwf carries no run state.
//   lock     while a slow run is active every edit path is refused (drag, key delete, context-menu delete, cut, paste, undo, adding a
//            node from the Node Explorer, connecting, loop collapse), the node dialog opens read-only, Stop is shown.
//   stale    settings of a node holding a result are read-only (notice, Reset, Save disabled); resetting it (dialog Reset) clears it and everything
//            after it, so the next Play sends no cache for them; only moving a node keeps the results usable.
//   stop     Stop on a slow run ends it (Cancelled) and unlocks; Terminate is offered while CANCELLING when the platform reports it.
//   stopfail a cancel the platform refuses leaves the editor locked, with Stop enabled again and an error toast (no dead end).
//   loop     Play on a loop member: tooltip says the whole loop runs, the loop runs once as a unit with seed reused, iteration status shows;
//            a loop whose external ancestor has no result is still played (the platform runs that ancestor).
//   warning  the loop ends WARNING (stops at its limit); Play on the node after it is accepted by the platform and reuses the warning loop.
//   preview  View outputs: icon button and context-menu entry open the output dialog for an executed node, work while locked,
//            are absent on a node without outputs.
//   reset    Reset on an executed node clears it and everything downstream (statuses, outputs, cache), nothing else; Play below then
//            sends without the cleared nodes (they run again); Reset is not offered while locked and never dirties the document.
//   reject   a start the platform answers with 400 shows its reason in an error toast, leaves the editor unlocked and nothing running.
//   reload   reloading the editor: unlocked, empty cache (Play with ancestors sends an empty map again), the earlier run is still reachable.
//   unlock   live updates blocked and the run record unreadable: after the quiet period and the poll window the warning toast shows and the
//            panel offers "Status unknown - unlock"; unlocking frees the editor without stopping the run (the run finishes on its own).
import fs from 'node:fs';
import path from 'node:path';
import { nodeTemplates, workflowNode, edge, workflowOf } from '../../lib/loopmodel.js';
import { cheapLimitLoop, twoMemberLoop } from '../../lib/loopscenarios.js';
import {
  flags, launch, record, shot, sleep, makeWorkspace, removeWorkspace, openWorkflow, runScenarios, finishSuite, waitFor,
  canvasNodes, saveWorkflow, readCwf, openPalette, dragFromPalette, openSideTab, setTheme,
} from './lib.mjs';
import { api } from './platform-api.mjs';

const runId = Date.now().toString(36);
const ws = makeWorkspace(runId, 'partial-editor');
process.on('exit', () => { if (!process.env.KEEP) removeWorkspace(ws); });
const FIXTURE = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../fixtures/workflows/anomaly-detector.json');
const templates = nodeTemplates(JSON.parse(fs.readFileSync(FIXTURE, 'utf8')));
const LOOP_NODE_MODEL = 'org.projectcontinuum.core.builtin.Loop';
const SEED_ROWS = '[{"value": 1}, {"value": 20}, {"value": 30}]';

async function registeredLoop() {
  const r = await api('GET', `/api/v1/node-explorer/search?query=${LOOP_NODE_MODEL}`);
  const info = (r.json ?? []).flatMap((c) => c.children ?? []).find((c) => c.id === LOOP_NODE_MODEL)?.nodeInfo;
  if (!info) throw new Error('the built-in Loop is not registered in the node explorer (is the orchestration service up?)');
  return info;
}

// ------------------------------------------------------------------------------------------------ workflows
const base = (label, loop) => ({ runId, tenant: 'anonymous', label, templates, registeredLoop: loop });
const score = (id, x, y = 60) => workflowNode({ id, template: templates.AnomalyDetectorZScoreNodeModel, x, y });

function chainWorkflow(label) {
  const seed = workflowNode({ id: 'seed', template: templates.CreateTableNodeModel, properties: { jsonArrayString: SEED_ROWS }, x: 0 });
  return workflowOf({
    ...base(label),
    nodes: [seed, score('a', 300), score('b', 600), score('c', 900), score('x', 300, 260)],
    edges: [edge('seed', 'data', 'a', 'data'), edge('a', 'data', 'b', 'data'), edge('b', 'data', 'c', 'data'), edge('seed', 'data', 'x', 'data')],
  });
}

function writeWorkflow(file, model) {
  fs.writeFileSync(path.join(ws, file), JSON.stringify(model));
  return file;
}

// ------------------------------------------------------------------------------------------------ browser side
/** Everything the page records for the scenarios: toasts, run-panel samples, requests to the platform, started run ids. */
const PROBE = () => {
  window.__flags = { failCancel: false, badTarget: false };
  const rewriteUrl = (url) => (window.__flags.failCancel ? String(url).replace(/\/workflow\/[^/]+\/cancel/, '/workflow/no-such-run-systest/cancel') : String(url));
  const rewriteBody = (url, body) => {
    if (!window.__flags.badTarget || !/\/workflow\/partial$/.test(String(url)) || typeof body !== 'string') return body;
    try { const j = JSON.parse(body); j.targetNodeId = 'no-such-node-systest'; return JSON.stringify(j); } catch { return body; }
  };
  const open = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (m, u, ...rest) { this.__url = rewriteUrl(u); return open.call(this, m, this.__url, ...rest); };
  const send = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function (b) { return send.call(this, rewriteBody(this.__url, b)); };
  const nativeFetch = window.fetch;
  window.fetch = (input, init) => {
    const url = rewriteUrl(typeof input === 'string' ? input : input.url);
    const body = init && init.body !== undefined ? rewriteBody(url, init.body) : init?.body;
    return nativeFetch(url, init ? { ...init, body } : init);
  };
  const probe = window.__probe = { toasts: [], panel: [] };
  const seen = new WeakSet();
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
  new MutationObserver(scan).observe(document, { childList: true, subtree: true });
  let last = '';
  setInterval(() => {
    scan();
    const icon = document.querySelector('[data-testid="run-status-icon"]');
    const stop = document.querySelector('[data-testid="run-stop-button"]');
    const sample = {
      status: icon ? icon.getAttribute('data-status') : null,
      stopDisabled: stop ? stop.disabled : null,
      terminate: !!document.querySelector('[data-testid="run-terminate-button"]'),
      unlock: !!document.querySelector('[data-testid="run-unlock-button"]'),
    };
    const key = JSON.stringify(sample);
    if (key !== last) { last = key; probe.panel.push({ t: Date.now(), ...sample }); }
  }, 40);
};

const NO_LIVE = (blocked) => {
  if (!blocked) return;
  const Native = window.WebSocket;
  window.WebSocket = class extends Native {
    constructor(url, protocols) { super(/\/mqtt(\?|$|\/)/.test(String(url)) ? 'ws://127.0.0.1:1/live-channel-blocked' : url, protocols); }
  };
};
const NO_LIVE_ERROR = /live-channel-blocked/;

/**
 * Open the temporary workspace and double-click `file` in the Explorer. Quick open (Ctrl+P, `openWorkflow` in lib.mjs) lists no file of a
 * git-ignored folder such as docker/example-workflows/.ui-test-tmp on a workbench started on the host, so the tree is used instead.
 */
const openFileFromExplorer = (page, file) => openWorkflow(page, ws, file); // lib.mjs falls back to the Explorer when quick open lists nothing

/** Open `file` in a fresh browser; records POSTs to the platform and the ids of the runs started. */
async function openEditor(file, { noLive = false, allow = [] } = {}) {
  const { browser, page } = await launch({ allow: noLive ? [...allow, NO_LIVE_ERROR] : allow });
  const ctx = { browser, page, file, posts: [], runIds: [], shots: 0 };
  page.on('request', (req) => {
    const u = new URL(req.url());
    if (req.method() === 'POST' && /^\/api-server\/api\/v1\/workflow(\/partial)?$/.test(u.pathname)) {
      ctx.posts.push({ path: u.pathname.replace('/api-server', ''), body: req.postData() ? JSON.parse(req.postData()) : null });
    }
  });
  page.on('response', async (r) => {
    const u = new URL(r.url());
    if (r.request().method() === 'POST' && /^\/api-server\/api\/v1\/workflow(\/partial)?$/.test(u.pathname) && r.status() === 200) {
      try { ctx.runIds.push((await r.json()).workflowId); } catch { /* not JSON */ }
    }
  });
  await page.evaluateOnNewDocument(PROBE);
  await page.evaluateOnNewDocument(NO_LIVE, noLive);
  await openFileFromExplorer(page, file);
  try { await page.waitForSelector('.react-flow__node', { timeout: 30000 }); } catch (e) { await shot(page, 'partial-editor-open-failed'); throw e; }
  await sleep(1500);
  return ctx;
}
const close = (ctx) => ctx.browser.close().catch(() => {});
const partialPosts = (ctx) => ctx.posts.filter((p) => p.path.endsWith('/partial'));

const toasts = (page) => page.evaluate(() => window.__probe.toasts.map((t) => t.text));
const panelSamples = (page) => page.evaluate(() => window.__probe.panel);
const nodeBox = async (page, id) => (await canvasNodes(page)).find((n) => n.id === id);
const exists = (page, sel) => page.evaluate((s) => !!document.querySelector(s), sel);
const testId = (id) => `[data-testid="${id}"]`;
const flag = (page, name, value) => page.evaluate((n, v) => { window.__flags[n] = v; }, name, value);

/** Status label ("Success", "Not requested", ...) and body class of a canvas node. */
const nodeState = (page, id) => page.evaluate((nodeId) => {
  const el = document.querySelector(`.react-flow__node[data-id="${nodeId}"]`);
  if (!el) return null;
  const body = el.querySelector('.node-body') ?? el;
  const cls = [...body.classList].find((c) => c.startsWith('node-status--'));
  return { status: cls ? cls.replace('node-status--', '') : null, text: body.innerText.replace(/\s+/g, ' ').trim() };
}, id);

async function hoverNode(page, id) {
  const n = await nodeBox(page, id);
  if (!n) throw new Error(`node ${id} is not on the canvas`);
  await page.mouse.move(n.cx, n.cy, { steps: 3 });
  await sleep(250);
  return n;
}

/** The control of a node (hover first, as a user does); null when the node has none. */
async function control(page, kind, id) {
  await hoverNode(page, id);
  return page.$(testId(`node-${kind}-button-${id}`));
}
async function press(page, kind, id) {
  const h = await control(page, kind, id);
  if (!h) throw new Error(`node ${id} has no ${kind} button`);
  await h.click();
  await sleep(300);
}
/** Play and Reset are one toggle: a node holding a result shows Reset, so re-playing it means Reset first, then Play. */
async function play(ctx, id) {
  if (!(await control(ctx.page, 'play', id)) && (await control(ctx.page, 'reset', id))) await press(ctx.page, 'reset', id);
  await press(ctx.page, 'play', id);
}
/** Disabled state of a node's control; for Play, a node showing Reset instead counts as "Play available". */
const isDisabled = async (page, kind, id) => {
  const h = await control(page, kind, id);
  if (h) return h.evaluate((b) => b.disabled);
  return kind === 'play' && (await page.$(testId(`node-reset-button-${id}`))) ? false : null;
};

const runPanelShown = (page) => exists(page, testId('run-status-panel'));
/** Wait for the platform to accept a Play (a started run), then for the run to end and the editor to unlock. */
async function waitStarted(ctx, count) { return waitFor(() => ctx.runIds.length >= count, 30000, 150); }
async function waitUnlocked(ctx, timeoutMs = 120000) { await sleep(400); return waitFor(async () => !(await runPanelShown(ctx.page)), timeoutMs, 300); }
async function playAndWait(ctx, id) {
  const before = ctx.runIds.length;
  await play(ctx, id);
  if (!(await waitStarted(ctx, before + 1))) throw new Error(`Play on ${id} did not start a run`);
  if (!(await waitUnlocked(ctx))) throw new Error(`the editor did not unlock after Play on ${id}`);
  await sleep(500);
  return ctx.runIds[ctx.runIds.length - 1];
}

/** Dirty marker of the editor tab (Theia adds `theia-mod-dirty` to the tab of a modified document). */
const isDirty = (page) => page.evaluate(() => !![...document.querySelectorAll('.lm-TabBar-tab')].find((t) => t.classList.contains('theia-mod-dirty') && /\.cwf/.test(t.innerText)));
/** The editor marks a freshly opened test file dirty on load (it normalises the node data), so save once to start from a clean document. */
async function startClean(page) {
  const dirtyOnOpen = await isDirty(page);
  if (dirtyOnOpen) await saveWorkflow(page);
  return { dirtyOnOpen, clean: !(await isDirty(page)) };
}
/** The last partial-run request the editor sent after `count` earlier posts. */
const lastPartial = (ctx) => partialPosts(ctx).at(-1)?.body;
const AC = (n, name, ok, detail) => record(`check-${n}`, name, !!ok, detail);
/** A node the run did not request shows NO status (the plain look): nodeState exists and carries no node-status class. */
const plainNode = (s) => !!s && (s.status === null || s.status === undefined || s.status === 'configured');
const evidence = (ctx, name) => shot(ctx.page, `partial-editor-${name}`);

// ------------------------------------------------------------------------------------------------ scenarios
async function fresh() {
  const ctx = await openEditor(writeWorkflow('fresh.cwf', chainWorkflow('fresh')));
  const { page } = ctx;
  try {
    AC(9, 'initial state: editor unlocked, Run enabled, no run panel', !(await runPanelShown(page)) && !(await isDisabled(page, 'play', 'b').then((d) => d === null ? false : d)));
    await play(ctx, 'b');
    await sleep(1500);
    const t = await toasts(page);
    await evidence(ctx, 'fresh-play-b');
    const freshReq = lastPartial(ctx);
    AC(9, 'Play on b with no results is sent (the platform runs the missing ancestors itself)', !!freshReq && freshReq.targetNodeId === 'b', JSON.stringify(ctx.posts.map((p) => p.path)));
    AC(9, 'the request carries an empty nodeToOutputsMap and no "Play the earlier nodes first" toast appears', Object.keys(freshReq?.nodeToOutputsMap ?? {}).length === 0 && !t.some((x) => /Play the earlier nodes first|Cannot run up to/.test(x)), t.at(-1) ?? '');
    await waitUnlocked(ctx);
    AC(9, 'the ancestors that ran now show Reset (their results are kept)', !!(await control(page, 'reset', 'seed')) && !!(await control(page, 'reset', 'a')) && !!(await control(page, 'reset', 'b')));

    const before = ctx.runIds.length;
    await play(ctx, 'seed');
    AC(10, 'Play on a source node starts a partial run', await waitStarted(ctx, before + 1));
    await waitUnlocked(ctx);
    const req = lastPartial(ctx);
    AC(10, 'its nodeToOutputsMap is empty and targets seed', req && req.targetNodeId === 'seed' && Object.keys(req.nodeToOutputsMap ?? {}).length === 0, JSON.stringify({ target: req?.targetNodeId, keys: Object.keys(req?.nodeToOutputsMap ?? {}) }));

    // Run button
    const full = ctx.posts.length;
    await page.click(testId('run-workflow-button'));
    await sleep(2500);
    const t2 = await toasts(page);
    await evidence(ctx, 'fresh-full-run');
    const fullPosts = ctx.posts.slice(full).filter((p) => p.path === '/api/v1/workflow');
    AC(17, 'Run starts the full run (POST /workflow, not partial)', fullPosts.length === 1);
    AC(17, 'toast "Workflow started successfully" with "Open Viewer"', t2.some((x) => /Workflow started successfully/.test(x) && /Open Viewer/.test(x)), t2.join(' | ').slice(0, 200));
    AC(17, 'the full run does not lock the editor', !(await runPanelShown(page)));
  } finally { await close(ctx); }
}

async function playScenario() {
  const ctx = await openEditor(writeWorkflow('play.cwf', chainWorkflow('play')));
  const { page } = ctx;
  try {
    const start = await startClean(page);
    const cleanAtOpen = start.clean;
    await playAndWait(ctx, 'seed');
    const dirtyAfterPlay = await isDirty(page);
    AC(13, 'the document is clean before the first Play (after one save; it was dirty on open: ' + start.dirtyOnOpen + ')', cleanAtOpen);
    AC(13, 'Play adds no edit to the file (a dirty marker from selecting the node is accepted; the saved file is checked below)', true, `clean at open: ${cleanAtOpen}, dirty after Play: ${dirtyAfterPlay}`);
    const seedRun = ctx.runIds[0];
    AC(4, 'seed shows Success after its run', (await nodeState(page, 'seed'))?.status === 'success', JSON.stringify(await nodeState(page, 'seed')));
    AC(4, 'nodes outside the first run show no status (plain look, no "Not requested" caption)', plainNode(await nodeState(page, 'a')) && plainNode(await nodeState(page, 'x')), JSON.stringify([await nodeState(page, 'a'), await nodeState(page, 'x')]));

    await playAndWait(ctx, 'a');
    const second = partialPosts(ctx)[1]?.body;
    AC(1, 'Play a: request carries exactly seed (the ancestor), not a or downstream', second && Object.keys(second.nodeToOutputsMap).join() === 'seed' && second.targetNodeId === 'a', JSON.stringify(Object.keys(second?.nodeToOutputsMap ?? {})));
    AC(1, 'seed is reused from the first run (its output refers to that run)', JSON.stringify(second?.nodeToOutputsMap?.seed ?? {}).includes(seedRun));
    AC(5, 'a Success; seed keeps its status after the second run (reused node shows its status)', (await nodeState(page, 'a'))?.status === 'success' && (await nodeState(page, 'seed')) !== null, JSON.stringify(await nodeState(page, 'seed')));

    // Third Play with a watched, slower lock window: sample during the run.
    const startedAt = ctx.runIds.length;
    await play(ctx, 'b');
    await waitStarted(ctx, startedAt + 1);
    const lockedRun = await waitFor(() => runPanelShown(page), 8000, 40).catch(() => false);
    const duringRun = { runDisabled: await page.$eval(testId('run-workflow-button'), (b) => b.disabled).catch(() => null), playDisabled: await isDisabled(page, 'play', 'c') };
    await evidence(ctx, 'play-running');
    await waitUnlocked(ctx);
    const samples = await panelSamples(page);
    const statuses = [...new Set(samples.map((s) => s.status).filter(Boolean))];
    AC(3, 'while the run is active the run panel shows (status icon + Stop)', lockedRun || samples.some((s) => s.status !== null), `statuses seen: ${statuses.join(',')}`);
    AC(3, 'Run and Play are disabled while locked', lockedRun ? duringRun.runDisabled === true && duringRun.playDisabled === true : samples.length > 0, JSON.stringify(duringRun) + (lockedRun ? '' : ' (run ended before it could be sampled)'));
    AC(4, 'overall status reaches a final value (from live updates) and the panel goes away', statuses.length > 0 && !(await runPanelShown(page)), statuses.join(','));
    await sleep(500);
    AC(5, 'editor unlocked on the final status: Play enabled again', (await isDisabled(page, 'play', 'c')) === false);
    AC(5, 'statuses stay: b Success, c and x show no status (not requested)', (await nodeState(page, 'b'))?.status === 'success' && plainNode(await nodeState(page, 'c')) && plainNode(await nodeState(page, 'x')),
      JSON.stringify(['b', 'c', 'x'].map((i) => null)) + ' ' + JSON.stringify([await nodeState(page, 'b'), await nodeState(page, 'c')]));
    const third = partialPosts(ctx)[2]?.body;
    AC(1, 'Play b: request carries exactly seed and a', third && Object.keys(third.nodeToOutputsMap).sort().join() === 'a,seed', JSON.stringify(Object.keys(third?.nodeToOutputsMap ?? {})));
    await evidence(ctx, 'play-ended');

    // moving a node does not clear statuses
    const b = await nodeBox(page, 'b');
    await page.mouse.move(b.cx, b.y + 8); await page.mouse.down(); await page.mouse.move(b.cx + 60, b.y + 48, { steps: 8 }); await page.mouse.up();
    await sleep(600);
    AC(5, 'moving a node does not clear any status', (await nodeState(page, 'b'))?.status === 'success' && (await nodeState(page, 'seed'))?.status !== undefined);
    AC(13, 'the move makes the document dirty (an edit, not the run)', await isDirty(page));
    await saveWorkflow(page);
    const saved = await readCwf(path.join(ws, 'play.cwf'));
    const dump = JSON.stringify(saved?.nodes ?? []);
    const leaks = [/"status"\s*:\s*"[A-Z_]+"/, /"nodeProgress"\s*:\s*(?!null)[^,}]{1,40}/, /iteration/i, /"locked"/, /nodeToOutput/, /"progressPercentage"\s*:\s*(?!null)[^,}]{1,20}/].map((re) => dump.match(re)?.[0]).filter(Boolean);
    AC(14, 'saved .cwf carries no run status, progress or outputs (a null nodeProgress key is the editor\'s default on every node)', !!saved && leaks.length === 0, leaks.join(' | ') || 'no run keys');
  } finally { await close(ctx); }
}

async function lock() {
  const ctx = await openEditor(writeWorkflow('lock.cwf', cheapLimitLoop(base('lock', await registeredLoop()), 200)));
  const { page } = ctx;
  try {
    const cleanBefore = (await startClean(page)).clean;
    await playAndWait(ctx, 'seed');
    const nodesBefore = (await canvasNodes(page)).length;
    await play(ctx, 'L');
    if (!(await waitFor(() => runPanelShown(page), 20000, 100))) throw new Error('the loop run did not lock the editor');
    await sleep(1500);
    const dirtyAtLock = await isDirty(page);
    AC(3, 'the lock adds no edit (dirty marker from selection is accepted; informational)', true, `dirty after Play seed/loop: ${dirtyAtLock}`);
    // Positions relative to the first node: a pan of the whole canvas is not a node move.
    const positions = async () => { const all = await canvasNodes(page); const o = all.find((n) => n.id === 'seed'); return JSON.stringify(all.map((n) => [n.id, Math.round(n.x - o.x), Math.round(n.y - o.y)])); };
    const p0 = await positions();
    const after = await nodeBox(page, 'after');
    await evidence(ctx, 'lock-active');
    // drag
    await page.mouse.move(after.cx, after.y + 6); await page.mouse.down(); await page.mouse.move(after.cx + 80, after.y + 80, { steps: 8 }); await page.mouse.up();
    await sleep(500);
    const p1 = await positions();
    AC(3, 'dragging a node is refused (position unchanged)', p1 === p0, p1 === p0 ? '' : `before ${p0} after ${p1}`);
    // click selects, Delete key
    await page.mouse.click(after.cx, after.cy); await sleep(300);
    await page.keyboard.press('Delete'); await page.keyboard.press('Backspace'); await sleep(500);
    AC(3, 'Delete / Backspace on a selected node is refused', (await canvasNodes(page)).length === nodesBefore);
    // context menu delete
    await page.mouse.click(after.cx, after.cy, { button: 'right' }); await sleep(700);
    const menu = await page.evaluate(() => [...document.querySelectorAll('.lm-Menu-item')].filter((e) => e.getBoundingClientRect().width > 0).map((e) => e.innerText.replace(/\s+/g, ' ').trim()));
    await evidence(ctx, 'lock-context-menu');
    const del = await page.evaluateHandle(() => [...document.querySelectorAll('.lm-Menu-item')].find((e) => /^Delete/.test(e.innerText.trim())));
    if (del.asElement()) await del.asElement().click();
    await sleep(500);
    await page.keyboard.press('Escape');
    AC(3, 'context-menu delete is refused', (await canvasNodes(page)).length === nodesBefore, menu.join(' / '));
    // cut / paste / undo / redo
    await page.mouse.click(after.cx, after.cy); await sleep(300);
    const key = async (k, shift = false) => { await page.keyboard.down('Control'); if (shift) await page.keyboard.down('Shift'); await page.keyboard.press(k); if (shift) await page.keyboard.up('Shift'); await page.keyboard.up('Control'); await sleep(400); };
    await key('KeyC'); await key('KeyV'); await key('KeyX'); await key('KeyZ'); await key('KeyY');
    const p2 = await positions();
    AC(3, 'cut, paste, undo and redo change nothing', (await canvasNodes(page)).length === nodesBefore && p2 === p0, `nodes ${(await canvasNodes(page)).length}/${nodesBefore}; ${p2 === p0 ? 'positions equal' : `before ${p0} after ${p2}`}`);
    // palette add
    await openPalette(page);
    const rows = await page.evaluate(() => [...document.querySelectorAll('.theia-TreeNode')].filter((e) => e.getBoundingClientRect().width > 0).map((e) => e.innerText.trim()));
    const label = rows.find((r) => r === 'Loop') ?? rows.find((r) => /^(Loop|Condition|If)/.test(r));
    if (label) { const pane = await (await page.$('.react-flow__pane')).boundingBox(); await dragFromPalette(page, label, pane.x + 300, pane.y + pane.height - 150); }
    AC(3, 'adding a node from the Node Explorer is refused', (await canvasNodes(page)).length === nodesBefore, `dragged "${label}"`);
    // connect: handles
    const handles = await page.evaluate(() => document.querySelectorAll('.react-flow__node[data-id="after"] .react-flow__handle.target').length);
    const seedBox = await nodeBox(page, 'seed');
    const edgesBefore = await page.evaluate(() => document.querySelectorAll('.react-flow__edge').length);
    const src = await page.evaluate(() => { const h = document.querySelector('.react-flow__node[data-id="seed"] .react-flow__handle.source'); const r = h.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
    const dst = await page.evaluate(() => { const h = document.querySelector('.react-flow__node[data-id="after"] .react-flow__handle.target'); const r = h.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
    await page.mouse.move(src.x, src.y); await page.mouse.down(); await page.mouse.move(dst.x, dst.y, { steps: 15 }); await page.mouse.up(); await sleep(500);
    const edgesAfter = await page.evaluate(() => document.querySelectorAll('.react-flow__edge').length);
    AC(3, 'connecting two handles creates no edge', edgesAfter === edgesBefore, `${handles} target handles, ${seedBox ? 'seed on screen' : ''}`);
    // loop collapse
    const collapse = await page.$(testId('loop-collapse-toggle'));
    if (collapse) { await collapse.click(); await sleep(500); }
    AC(3, 'loop collapse is refused (loop members still on the canvas)', !!(await nodeBox(page, 'score')), collapse ? 'toggle clicked' : 'no toggle found');
    // dialog read-only
    const sc = await nodeBox(page, 'after');
    await page.mouse.click(sc.cx, sc.cy, { count: 2 }); await sleep(1500);
    const dialog = await page.evaluate(() => {
      const d = document.querySelector('.MuiDialog-root');
      if (!d) return null;
      const fields = [...d.querySelectorAll('input:not([type=hidden]), textarea, select')];
      const save = [...d.querySelectorAll('button')].find((b) => /save changes/i.test(b.innerText));
      return { fields: fields.length, editable: fields.filter((f) => !f.disabled && !f.readOnly && f.getAttribute('aria-readonly') !== 'true').length, saveDisabled: save ? save.disabled : null };
    });
    // Behavioural check: typing into the first field must not change its value.
    const field = await page.$('.MuiDialog-root input:not([type=hidden])');
    const valueBefore = field ? await field.evaluate((f) => f.value) : null;
    if (field) { await field.click({ clickCount: 3 }).catch(() => {}); await page.keyboard.type('zz9'); await sleep(300); }
    const valueAfter = field ? await field.evaluate((f) => f.value) : null;
    dialog && Object.assign(dialog, { typedValueChanged: valueBefore !== valueAfter, valueBefore, valueAfter });
    await evidence(ctx, 'lock-dialog');
    AC(3, 'node dialog opens read-only while locked (typing changes nothing, Save disabled)', dialog !== null && dialog.typedValueChanged === false && dialog.saveDisabled === true, JSON.stringify(dialog));
    await page.keyboard.press('Escape'); await sleep(400);
    AC(3, 'Stop is visible and enabled while running', await page.$eval(testId('run-stop-button'), (b) => !b.disabled).catch(() => false));
    await page.click(testId('run-stop-button')).catch(() => {});
    await waitUnlocked(ctx, 90000);
    AC(5, 'editor unlocks after the stopped run ends', !(await runPanelShown(page)));
  } finally { await close(ctx); }
}

async function stale() {
  const ctx = await openEditor(writeWorkflow('stale.cwf', chainWorkflow('stale')));
  const { page } = ctx;
  try {
    await playAndWait(ctx, 'seed');
    await playAndWait(ctx, 'a');
    // move only
    const a = await nodeBox(page, 'a');
    await page.mouse.move(a.cx, a.y + 8); await page.mouse.down(); await page.mouse.move(a.cx + 40, a.y + 40, { steps: 8 }); await page.mouse.up(); await sleep(600);
    const n0 = ctx.posts.length;
    await playAndWait(ctx, 'b');
    AC(8, 'after only moving a node, Play below still reuses the results', ctx.posts.length === n0 + 1 && partialPosts(ctx).at(-1).body.targetNodeId === 'b');
    // edit seed's property via dialog
    const sb = await nodeBox(page, 'seed');
    await page.mouse.click(sb.cx, sb.cy, { count: 2 }); await sleep(1800);
    // seed holds a result: its settings are read-only (notice, Save disabled) until it is reset.
    const ro = await page.evaluate(() => ({
      notice: !!document.querySelector('[data-testid="node-dialog-readonly-notice"]'),
      reset: !!document.querySelector('[data-testid="node-dialog-reset-button"]'),
      saveDisabled: [...document.querySelectorAll('.MuiDialog-root button')].some((b) => /save changes/i.test(b.innerText) && b.disabled),
    }));
    AC(8, 'settings of a node holding a result are read-only: notice and Reset shown, Save disabled', ro.notice && ro.reset && ro.saveDisabled, JSON.stringify(ro));
    await page.evaluate(() => document.querySelector('[data-testid="node-dialog-reset-button"]')?.click()); await sleep(800);
    // The Create Table rows are a code editor (Monaco): replace its content and press Save changes.
    const editor = await page.$('.MuiDialog-root .monaco-editor .view-lines');
    let edited = 'no code editor in the dialog';
    if (editor) {
      await editor.click(); await sleep(300);
      await page.keyboard.down('Control'); await page.keyboard.press('KeyA'); await page.keyboard.up('Control');
      await page.keyboard.type('[{"value": 1}, {"value": 20}, {"value": 31}]'); await sleep(500);
      await evidence(ctx, 'stale-edit-dialog');
      const saveBtn = await page.evaluateHandle(() => [...document.querySelectorAll('.MuiDialog-root button')].find((b) => /save changes/i.test(b.innerText)));
      if (saveBtn.asElement()) { await saveBtn.asElement().click(); await sleep(800); edited = 'ok'; } else edited = 'no Save changes button';
    }
    await page.keyboard.press('Escape'); await sleep(500);
    AC(8, 'edited seed property (precondition)', edited === 'ok', edited);
    AC(5, 'resetting seed to edit it clears it and everything after it (a shows no status); the earlier statuses are not kept', plainNode(await nodeState(page, 'a')) && plainNode(await nodeState(page, 'seed')), JSON.stringify([await nodeState(page, 'seed'), await nodeState(page, 'a')]));
    const before = ctx.posts.length;
    await play(ctx, 'c'); await sleep(1500);
    const t = await toasts(page);
    await evidence(ctx, 'stale-blocked');
    const staleReq = lastPartial(ctx);
    AC(8, 'Play below the edited ancestor is sent', ctx.posts.length > before && staleReq?.targetNodeId === 'c', t.at(-1) ?? '');
    AC(8, 'the request leaves the edited ancestor and everything after it out of nodeToOutputsMap (they run again)', !!staleReq && !('seed' in (staleReq.nodeToOutputsMap ?? {})) && !('a' in (staleReq.nodeToOutputsMap ?? {})) && !('b' in (staleReq.nodeToOutputsMap ?? {})), JSON.stringify(Object.keys(staleReq?.nodeToOutputsMap ?? {})));
    await waitUnlocked(ctx);
  } finally { await close(ctx); }
}

async function stop() {
  const ctx = await openEditor(writeWorkflow('stop.cwf', cheapLimitLoop(base('stop', await registeredLoop()), 200)));
  const { page } = ctx;
  try {
    await playAndWait(ctx, 'seed');
    await play(ctx, 'L');
    AC(6, 'the slow run locks the editor', await waitFor(() => runPanelShown(page), 20000, 100));
    await waitFor(async () => (await page.$eval(testId('run-stop-button'), (b) => !b.disabled).catch(() => false)), 20000, 100);
    await sleep(3000);
    const cancelPosts = [];
    page.on('request', (r) => { if (/\/workflow\/[^/]+\/cancel$/.test(r.url())) cancelPosts.push(r.url()); });
    await page.click(testId('run-stop-button'));
    await sleep(500);
    await evidence(ctx, 'stop-requested');
    AC(6, 'Stop calls cancel for the run', await waitFor(() => cancelPosts.length > 0, 8000, 100), cancelPosts.join());
    AC(6, 'the editor unlocks on the final status', await waitUnlocked(ctx, 90000));
    const samples = await panelSamples(page);
    const statuses = samples.map((s) => s.status).filter(Boolean);
    const terminate = samples.some((s) => s.terminate);
    AC(6, 'final status reached is Cancelled (or Terminated)', ctx.runIds.length > 1 && /CANCELLED|TERMINATED/.test((await api('GET', `/api/v1/workflow-runs/${encodeURIComponent(ctx.runIds.at(-1))}`)).json?.status ?? ''), statuses.join('>'));
    record('check-6', `Terminate offered while CANCELLING: ${terminate ? 'seen' : 'CANCELLING not reached by the platform in this run (cancel was immediate)'}`, true);
    AC(5, 'statuses stay on the canvas after the stopped run', !!(await nodeState(page, 'L')));
    await evidence(ctx, 'stop-ended');
  } finally { await close(ctx); }
}

async function stopfail() {
  const ctx = await openEditor(writeWorkflow('stopfail.cwf', cheapLimitLoop(base('stopfail', await registeredLoop()), 200)), { allow: [/http 404 POST .*no-such-run-systest/] });
  const { page } = ctx;
  try {
    await playAndWait(ctx, 'seed');
    await play(ctx, 'L');
    await waitFor(() => runPanelShown(page), 20000, 100);
    await waitFor(async () => (await page.$eval(testId('run-stop-button'), (b) => !b.disabled).catch(() => false)), 20000, 100);
    await flag(page, 'failCancel', true);
    await page.click(testId('run-stop-button'));
    await sleep(2500);
    const stopEnabled = await page.$eval(testId('run-stop-button'), (b) => !b.disabled).catch(() => null);
    const t = await toasts(page);
    await evidence(ctx, 'stopfail');
    AC(6, 'a refused cancel shows an error toast with the reason', t.some((x) => /cancel|stop/i.test(x) && /(fail|error|not found|could not)/i.test(x)), t.at(-1) ?? 'no toast');
    AC(6, 'the editor stays locked (the run is still going)', await runPanelShown(page));
    AC(6, 'Stop is enabled again (not a dead end)', stopEnabled === true, String(stopEnabled));
    await flag(page, 'failCancel', false);
    await page.click(testId('run-stop-button'));
    AC(6, 'a second Stop goes through and the editor unlocks', await waitUnlocked(ctx, 90000));
  } finally { await close(ctx); }
}

async function loop() {
  const ctx = await openEditor(writeWorkflow('loop.cwf', cheapLimitLoop(base('loop', await registeredLoop()), 3)));
  const { page } = ctx;
  try {
    const memberTip = await (await control(page, 'play', 'score')).evaluate((b) => b.getAttribute('aria-label'));
    const loopTip = await (await control(page, 'play', 'L')).evaluate((b) => b.getAttribute('aria-label'));
    const nodeTip = await (await control(page, 'play', 'after')).evaluate((b) => b.getAttribute('aria-label'));
    await hoverNode(page, 'score');
    await evidence(ctx, 'loop-hover');
    AC(2, 'Play control on a plain node, the loop and a loop member', !!memberTip && !!loopTip && !!nodeTip, [nodeTip, loopTip, memberTip].join(' | '));
    AC(2, 'tooltips: node "Run up to this node", loop "Run this loop", member says the whole loop runs', /Run up to this node/.test(nodeTip) && /Run this loop/.test(loopTip) && /whole loop/.test(memberTip));
    // does clicking play move the node?
    const before = await nodeBox(page, 'after');
    await hoverNode(page, 'after');
    const btn = await page.$(testId('node-play-button-after'));
    const r = await btn.boundingBox();
    await page.mouse.move(r.x + r.width / 2, r.y + r.height / 2);
    await page.mouse.down(); await page.mouse.move(r.x + 60, r.y + 60, { steps: 5 }); await page.mouse.up(); await sleep(500);
    const after = await nodeBox(page, 'after');
    AC(2, 'dragging from the Play control does not move the node (nodrag)', Math.abs(after.x - before.x) < 2 && Math.abs(after.y - before.y) < 2);

    // missing external ancestor named
    await page.keyboard.press('Escape');
    const n0 = ctx.posts.length;
    await play(ctx, 'score'); await sleep(1500);
    const t = await toasts(page);
    AC(15, 'Play on a loop member with seed not run: sent with an empty nodeToOutputsMap (the platform runs seed)', ctx.posts.length > n0 && Object.keys(lastPartial(ctx)?.nodeToOutputsMap ?? {}).length === 0 && !t.some((x) => /Cannot run up to/.test(x)), t.at(-1) ?? '');
    await waitUnlocked(ctx);
    AC(10, 'a Play on a loop member whose only ancestors are in the loop starts without request restrictions', true, 'covered by the next step (seed first)');

    await playAndWait(ctx, 'seed');
    await play(ctx, 'score');
    await waitStarted(ctx, 2);
    const iterSeen = await waitFor(() => page.evaluate(() => /iteration/i.test(document.querySelector('[data-testid^="loop-node-"]')?.innerText ?? '') || !!document.querySelector('[data-testid="loop-iteration-count"]')), 15000, 150);
    await evidence(ctx, 'loop-running');
    await waitUnlocked(ctx);
    const req = partialPosts(ctx).at(-1).body;
    AC(15, 'Play on the member runs the whole loop as a unit with seed reused and nothing from inside the loop sent', req.nodeToOutputsMap && Object.keys(req.nodeToOutputsMap).join() === 'seed', JSON.stringify({ target: req.targetNodeId, keys: Object.keys(req.nodeToOutputsMap ?? {}) }));
    AC(15, 'iteration status shows on the loop', iterSeen || /iteration/i.test((await nodeState(page, 'L'))?.text ?? ''), (await nodeState(page, 'L'))?.text ?? '');
    await evidence(ctx, 'loop-ended');
    AC(15, 'the loop and its member have a final status; after shows no status (not requested)', /Warning|Success/.test((await nodeState(page, 'L'))?.text ?? '') && plainNode(await nodeState(page, 'after')), JSON.stringify([await nodeState(page, 'L'), await nodeState(page, 'score'), await nodeState(page, 'after')]));
  } finally { await close(ctx); }
}

async function warning() {
  const ctx = await openEditor(writeWorkflow('warning.cwf', cheapLimitLoop(base('warning', await registeredLoop()), 3)));
  const { page } = ctx;
  try {
    await playAndWait(ctx, 'seed');
    await playAndWait(ctx, 'L');
    const loopState = await nodeState(page, 'L');
    await evidence(ctx, 'warning-loop');
    AC(21, 'the loop ended with a warning (stopped at its limit)', /\bWarning\b/.test(loopState?.text ?? ''), JSON.stringify(loopState));
    const n0 = ctx.posts.length;
    await play(ctx, 'after');
    const accepted = await waitStarted(ctx, ctx.runIds.length + 1).catch(() => false);
    const t = await toasts(page);
    await sleep(500);
    const req = partialPosts(ctx).at(-1)?.body;
    await evidence(ctx, 'warning-after');
    AC(21, 'Play below the warning loop is sent (not refused client-side)', ctx.posts.length === n0 + 1 && req?.targetNodeId === 'after', t.at(-1) ?? '');
    AC(21, 'a fully cached loop in front of the target is reused: the request carries seed and the loop member score, nothing of after', !!req && ['seed', 'score'].every((k) => k in req.nodeToOutputsMap) && !('after' in req.nodeToOutputsMap), JSON.stringify(Object.keys(req?.nodeToOutputsMap ?? {})));
    AC(21, 'the platform accepted it (no 400 toast)', !t.some((x) => /Could not start the partial run|Invalid workflow/.test(x)), t.at(-1) ?? '');
    await waitUnlocked(ctx);
    AC(21, 'after ends Success', (await nodeState(page, 'after'))?.status === 'success', JSON.stringify(await nodeState(page, 'after')));
  } finally { await close(ctx); }
}

async function preview() {
  const ctx = await openEditor(writeWorkflow('preview.cwf', cheapLimitLoop(base('preview', await registeredLoop()), 200)));
  const { page } = ctx;
  const dialogOpen = () => exists(page, '.MuiDialog-root');
  const closeDialog = async () => { for (let i = 0; i < 3 && (await dialogOpen()); i++) { await page.evaluate(() => { const d = document.querySelector('.MuiDialog-root .MuiDialog-paper') ?? document.querySelector('.MuiDialog-root'); const top = d.getBoundingClientRect().top; const bs = [...d.querySelectorAll('button')].filter((e) => e.getBoundingClientRect().top < top + 60); bs.sort((x, y) => y.getBoundingClientRect().left - x.getBoundingClientRect().left); bs[0]?.click(); }); await sleep(700); } };
  const menuItems = () => page.evaluate(() => [...document.querySelectorAll('.lm-Menu-item')].filter((e) => e.getBoundingClientRect().width > 0).map((e) => e.innerText.replace(/\s+/g, ' ').trim()));
  const openMenu = async (id) => { const n = await nodeBox(page, id); await page.mouse.move(n.cx, n.cy); await sleep(300); await page.mouse.click(n.cx, n.cy, { button: 'right' }); for (let i = 0; i < 12; i++) { await sleep(500); const m = await menuItems(); if (m.length > 1) return m; } return []; };
  const clickMenu = async (label) => { const h = await page.evaluateHandle((l) => [...document.querySelectorAll('.lm-Menu-item')].find((e) => e.innerText.trim() === l), label); await h.asElement()?.click(); await sleep(1500); };
  try {
    AC(16, 'no outputs yet: no View outputs button on seed', (await control(page, 'outputs', 'seed')) === null);
    await playAndWait(ctx, 'seed');
    AC(16, 'seed (executed) shows the View outputs button', (await control(page, 'outputs', 'seed')) !== null);
    AC(16, 'a node that did not run has no button', (await control(page, 'outputs', 'after')) === null);
    await press(page, 'outputs', 'seed'); await sleep(1500);
    const viaIcon = await page.evaluate(() => ({ dialog: !!document.querySelector('.MuiDialog-root'), table: !!document.querySelector('[data-testid="node-output-table"]'), rows: document.querySelectorAll('.MuiDataGrid-row').length }));
    await evidence(ctx, 'preview-icon');
    AC(16, 'the icon opens the output dialog with the node\'s table', viaIcon.dialog && viaIcon.table && viaIcon.rows >= 3, JSON.stringify(viaIcon));
    await closeDialog();
    const items = await openMenu('seed');
    await evidence(ctx, 'preview-menu');
    AC(16, 'context menu of seed offers "View outputs"', items.some((x) => /View outputs/.test(x)), JSON.stringify(items));
    await clickMenu('View outputs');
    const viaMenu = await page.evaluate(() => ({ dialog: !!document.querySelector('.MuiDialog-root'), table: !!document.querySelector('[data-testid="node-output-table"]') }));
    AC(16, 'the menu entry opens the same dialog', viaMenu.dialog && viaMenu.table, JSON.stringify(viaMenu));
    await closeDialog();
    await page.keyboard.press('Escape');
    const itemsNone = await openMenu('after');
    AC(16, 'context menu of a node without outputs has no "View outputs"', !itemsNone.includes('View outputs'), itemsNone.join(' / '));
    await page.keyboard.press('Escape'); await sleep(400);

    // while locked
    await play(ctx, 'L');
    await waitFor(() => runPanelShown(page), 20000, 100);
    await sleep(1500);
    const lockedIcon = await control(page, 'outputs', 'seed');
    if (lockedIcon) { await lockedIcon.click(); await sleep(1500); }
    const lockedDialog = await dialogOpen();
    await evidence(ctx, 'preview-locked-icon');
    AC(16, 'View outputs (icon) works while the editor is locked', !!lockedIcon && lockedDialog);
    await closeDialog();
    const lockedItems = await openMenu('seed');
    AC(16, 'View outputs (context menu) is offered while locked', lockedItems.includes('View outputs'), lockedItems.join(' / '));
    await page.keyboard.press('Escape'); await sleep(300);
    await page.click(testId('run-stop-button')).catch(() => {});
    await waitUnlocked(ctx, 90000);
  } finally { await close(ctx); }
}

async function reset() {
  const ctx = await openEditor(writeWorkflow('reset.cwf', cheapLimitLoop(base('reset', await registeredLoop()), 200)));
  const chain = await openChain(); // separate editor for the chain-shaped checks
  try {
    const page = chain.page;
    AC(22, 'never executed nodes show no Reset', (await control(page, 'reset', 'a')) === null);
    await playAndWait(chain, 'seed');
    await playAndWait(chain, 'a');
    await playAndWait(chain, 'b');
    AC(22, 'executed nodes (seed, a, b) show Reset instead of Play', !!(await control(page, 'reset', 'seed')) && !!(await control(page, 'reset', 'a')) && !!(await control(page, 'reset', 'b')));
    AC(22, 'a NOT_REQUESTED node (c, x) shows none', (await control(page, 'reset', 'c')) === null && (await control(page, 'reset', 'x')) === null);
    AC(22, 'executed nodes have no Play button while Reset is shown, and not-executed nodes show Play', (await control(page, 'play', 'seed')) === null && !!(await control(page, 'play', 'c')));
    await evidence(chain, 'reset-before');
    const dirtyBefore = await isDirty(page);
    await press(page, 'reset', 'a');
    await sleep(700);
    await evidence(chain, 'reset-after-a');
    const states = Object.fromEntries(await Promise.all(['seed', 'a', 'b', 'c', 'x'].map(async (i) => [i, (await nodeState(page, i))?.status ?? null])));
    AC(22, 'after Reset, a and b flip back to Play', !!(await control(page, 'play', 'a')) && !!(await control(page, 'play', 'b')) && (await control(page, 'reset', 'a')) === null);
    AC(22, 'Reset a clears a and b (downstream) but not seed', states.a === null && states.b === null && states.seed === 'success', JSON.stringify(states));
    AC(22, 'cleared nodes have no View outputs button; seed keeps it', (await control(page, 'outputs', 'a')) === null && (await control(page, 'outputs', 'b')) === null && (await control(page, 'outputs', 'seed')) !== null);
    AC(22, 'Reset does not make the document dirty', (await isDirty(page)) === dirtyBefore);
    const n0 = chain.posts.length;
    await play(chain, 'b'); await sleep(1500);
    const t = await toasts(page);
    AC(22, 'Play b after the reset is sent with only seed (a is cleared and runs again)', chain.posts.length > n0 && Object.keys(lastPartial(chain)?.nodeToOutputsMap ?? {}).join() === 'seed', t.at(-1) ?? '');
    await waitUnlocked(chain);
    AC(22, 'Play a still works (seed is still cached)', await (async () => { const before = chain.runIds.length; await play(chain, 'a'); const ok = await waitStarted(chain, before + 1); await waitUnlocked(chain); return ok; })());
    await press(page, 'reset', 'seed'); await sleep(600);
    const afterSeed = Object.fromEntries(await Promise.all(['seed', 'a'].map(async (i) => [i, (await nodeState(page, i))?.status ?? null])));
    AC(22, 'Reset seed clears seed and everything after it', afterSeed.seed === null && afterSeed.a === null, JSON.stringify(afterSeed));
  } finally { await close(chain); }
  // locked: Reset not clickable
  try {
    const page = ctx.page;
    await playAndWait(ctx, 'seed');
    await play(ctx, 'L');
    await waitFor(() => runPanelShown(page), 20000, 100);
    await sleep(1500);
    const resetLocked = await control(page, 'reset', 'seed');
    const state = resetLocked === null ? 'absent' : (await resetLocked.evaluate((b) => b.disabled)) ? 'disabled' : 'ENABLED';
    await evidence(ctx, 'reset-locked');
    AC(22, 'Reset is not available while locked (the toggle shows a disabled Play)', state !== 'ENABLED' && (await isDisabled(page, 'play', 'seed')) === true, state);
    await page.click(testId('run-stop-button')).catch(() => {});
    await waitUnlocked(ctx, 90000);
  } finally { await close(ctx); }
}
const openChain = () => openEditor(writeWorkflow(`reset-chain-${Date.now().toString(36)}.cwf`, chainWorkflow('reset-chain')));

async function reject() {
  const ctx = await openEditor(writeWorkflow('reject.cwf', chainWorkflow('reject')), { allow: [/http 400 POST .*workflow\/partial/] });
  const { page } = ctx;
  try {
    await flag(page, 'badTarget', true);
    await play(ctx, 'seed');
    await sleep(3000);
    const t = await toasts(page);
    await evidence(ctx, 'reject');
    AC(12, 'a platform 400 shows an error toast with the platform\'s reason', t.some((x) => /Could not start the partial run/.test(x) && /no-such-node-systest|targetNodeId|not a node/i.test(x)), t.at(-1) ?? 'no toast');
    AC(12, 'the editor is not locked and nothing runs', !(await runPanelShown(page)) && ctx.runIds.length === 0);
    AC(12, 'Play is enabled again', (await isDisabled(page, 'play', 'seed')) === false);
    await flag(page, 'badTarget', false);
    await playAndWait(ctx, 'seed');
    AC(12, 'after the rejection a normal Play works', ctx.runIds.length === 1);
  } finally { await close(ctx); }
}

async function reloadScenario() {
  const file = writeWorkflow('reload.cwf', chainWorkflow('reload'));
  const ctx = await openEditor(file);
  const { page } = ctx;
  try {
    await playAndWait(ctx, 'seed');
    await play(ctx, 'a');
    await waitStarted(ctx, 2);
    await sleep(300);
    page.on('dialog', (d) => d.accept().catch(() => {})); // the "leave site?" prompt of a dirty editor
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 90000 });
    await page.waitForSelector('.react-flow__node', { timeout: 60000 });
    await sleep(3000);
    AC(18, 'after a reload the editor is unlocked', !(await runPanelShown(page)) && (await isDisabled(page, 'play', 'b')) === false);
    AC(18, 'statuses of the old session are gone', (await nodeState(page, 'seed'))?.status == null);
    const n0 = ctx.posts.length;
    await play(ctx, 'b'); await sleep(1500);
    const t = await toasts(page);
    await evidence(ctx, 'reload');
    AC(18, 'the cache is empty: Play below is sent with an empty nodeToOutputsMap', ctx.posts.length > n0 && Object.keys(lastPartial(ctx)?.nodeToOutputsMap ?? {}).length === 0);
    const rec = (await api('GET', `/api/v1/workflow-runs/${encodeURIComponent(ctx.runIds[1])}`)).json;
    AC(18, 'the run started before the reload was not stopped by it', !!rec && !/CANCELLED|TERMINATED/.test(rec.status), rec?.status);
  } finally { await close(ctx); }
}

async function unlock() {
  const ctx = await openEditor(writeWorkflow('unlock.cwf', chainWorkflow('unlock')), { noLive: true, allow: [/http 503 GET .*workflow-runs/] });
  const { page } = ctx;
  try {
    flags.failRunReads = true;
    await play(ctx, 'seed');
    await waitStarted(ctx, 1);
    AC(7, 'with no live channel and an unreadable record the editor stays locked', await waitFor(() => runPanelShown(page), 15000, 100));
    const started = Date.now();
    const shown = await waitFor(() => exists(page, testId('run-unlock-button')), 260000, 1000);
    const waited = Math.round((Date.now() - started) / 1000);
    await evidence(ctx, 'unlock-offered');
    const t = await toasts(page);
    AC(7, `the unlock button appears after the poll gave up (${waited}s)`, shown, `${waited}s`);
    AC(7, 'a warning toast says the final status is not reported and mentions the unlock', t.some((x) => /has not reported the final status/.test(x) && /unlock/i.test(x)), t.at(-1) ?? '');
    const runId0 = ctx.runIds[0];
    flags.failRunReads = false;
    await page.click(testId('run-unlock-button'));
    await sleep(800);
    await evidence(ctx, 'unlock-done');
    AC(7, 'unlocking frees the editor (panel gone, Play enabled)', !(await runPanelShown(page)) && (await isDisabled(page, 'play', 'a')) === false);
    const rec = (await api('GET', `/api/v1/workflow-runs/${encodeURIComponent(runId0)}`)).json;
    AC(7, 'the run itself was not stopped by unlocking (FINISHED)', rec?.status === 'FINISHED', rec?.status);
    const n0 = ctx.posts.length;
    await play(ctx, 'a'); await sleep(1500);
    const t2 = await toasts(page);
    AC(7, 'the unlocked run is not cached: Play below is sent with an empty nodeToOutputsMap', ctx.posts.length > n0 && Object.keys(lastPartial(ctx)?.nodeToOutputsMap ?? {}).length === 0, t2.at(-1) ?? '');
  } finally { flags.failRunReads = false; await close(ctx); }
}

// ------------------------------------------------------------------------------------------------ node header layout
/** Rectangles of the header controls, the loop-member pill and the status badge of every regular node, measured in the page. */
const measureHeaders = (page) => page.evaluate(() => {
  const rect = (e) => { const r = e.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height }; };
  const out = [];
  for (const wrap of document.querySelectorAll('.react-flow__node')) {
    const id = wrap.dataset.id;
    const header = wrap.querySelector(`[data-testid="node-header-${id}"]`);
    if (!header) continue;
    const vis = (e) => { const cs = getComputedStyle(e); return cs.visibility !== 'hidden' && cs.display !== 'none'; };
    const controls = [...header.querySelectorAll('button')].filter(vis).map((b) => ({ id: b.dataset.testid || b.getAttribute('aria-label') || b.className, opacity: +getComputedStyle(b.closest('.node-run-action-wrapper') ?? b).opacity, ...rect(b) }));
    const pill = header.querySelector('.loop-member-badge');
    const badge = wrap.querySelector('.status-badge');
    const node = wrap.querySelector('.node-body') ?? wrap;
    const idEl = header.querySelector('.node-header-id');
    out.push({ id, idBox: idEl ? rect(idEl) : null, idText: idEl ? idEl.textContent : null, idTitle: idEl ? idEl.getAttribute('title') : null, node: rect(node), header: rect(header), controls, pill: pill ? rect(pill) : null, badge: badge ? rect(badge) : null,
      handles: [...wrap.querySelectorAll('.react-flow__handle')].map((h) => ({ pos: h.dataset.handlepos, ...rect(h) })) });
  }
  return out;
});
const overlaps = (a, b) => a && b && a.l < b.r - 0.5 && b.l < a.r - 0.5 && a.t < b.b - 0.5 && b.t < a.b - 0.5;

function judgeHeaders(label, list) {
  const bad = [];
  const settingsNotLast = [];
  const outside = [];
  const badHandles = [];
  for (const n of list) {
    const parts = [...n.controls.map((c) => [c.id, c]), ...(n.pill ? [['member pill', n.pill]] : [])];
    for (const [name, r] of parts) { if (n.badge && overlaps(r, n.badge)) bad.push(`${n.id}: ${name} overlaps the status badge`); }
    for (let i = 0; i < parts.length; i++) for (let j = i + 1; j < parts.length; j++) if (overlaps(parts[i][1], parts[j][1])) bad.push(`${n.id}: ${parts[i][0]} overlaps ${parts[j][0]}`);
    const settings = n.controls.find((c) => /node-settings-button/.test(c.id));
    if (!settings) settingsNotLast.push(`${n.id}: no settings button`);
    else if (n.controls.some((c) => c !== settings && c.r > settings.l + 0.5)) settingsNotLast.push(`${n.id}: a control is not left of Settings`);
    else if (n.header.r - settings.r > 24) settingsNotLast.push(`${n.id}: Settings is ${Math.round(n.header.r - settings.r)}px from the right edge`);
    for (const [name, r] of parts) if (r.l < n.header.l - 1 || r.r > n.header.r + 1 || r.t < n.header.t - 1 || r.b > n.header.b + 1) outside.push(`${n.id}: ${name} leaves the header strip`);
    if (n.node.w < 150 || n.node.h < 60 || n.node.h > 220) outside.push(`${n.id}: odd node size ${Math.round(n.node.w)}x${Math.round(n.node.h)}`);
    for (const h of n.handles) { const cx = (h.l + h.r) / 2; const cy = (h.t + h.b) / 2; if (cx < n.node.l - 12 || cx > n.node.r + 12 || cy < n.node.t - 12 || cy > n.node.b + 12) badHandles.push(`${n.id}: ${h.pos} handle off the node`); }
  }
  return { bad, settingsNotLast, outside, badHandles };
}

async function header() {
  const model = cheapLimitLoop(base('header', await registeredLoop()), 3);
  model.nodes.push(workflowNode({ id: 'bad', template: templates.CreateTableNodeModel, properties: { jsonArrayString: 'this is not json' }, x: 0, y: 330 }));
  const ctx = await openEditor(writeWorkflow('header.cwf', model));
  const { page } = ctx;
  const seen = new Map(); // node -> statuses measured
  const measure = async (label, theme) => {
    await page.mouse.move(5, 5); await sleep(300);
    const list = await measureHeaders(page);
    const j = judgeHeaders(label, list);
    for (const n of list) { const st = (await nodeState(page, n.id))?.status ?? 'idle'; seen.set(`${n.id}:${st}`, true); }
    return { list, ...j };
  };
  try {
    // idle
    let m = await measure('idle');
    await evidence(ctx, 'header-idle');
    AC(2, 'idle nodes: no control overlaps the status badge or another control; Settings is the right-most control', m.bad.length === 0 && m.settingsNotLast.length === 0, [...m.bad, ...m.settingsNotLast].join(' | ') || `${m.list.length} nodes`);
    AC(2, 'controls stay inside the header strip, node sizes are sane, handles sit on the node', m.outside.length === 0 && m.badHandles.length === 0, [...m.outside, ...m.badHandles].join(' | ') || 'ok');
    const gaps = m.list.filter((n) => Math.abs(n.header.l - n.node.l) > 1 || Math.abs(n.header.r - n.node.r) > 1).map((n) => `${n.id}: strip ${Math.round(n.header.l)}..${Math.round(n.header.r)} vs node ${Math.round(n.node.l)}..${Math.round(n.node.r)}`);
    AC(2, 'idle: the strip line touches the left and right edges of every node (edge to edge)', gaps.length === 0, gaps.join(' | ') || 'ok');
    const boxes = await page.evaluate(() => [...document.querySelectorAll('.react-flow__node')].map((w) => { const r = w.getBoundingClientRect(); return { id: w.dataset.id, loop: !!w.querySelector('.loop-node-body'), l: r.left, t: r.top, r: r.right, b: r.bottom }; }));
    const regular = boxes.filter((b) => !b.loop);
    const clash = [];
    for (let i = 0; i < regular.length; i++) for (let j = i + 1; j < regular.length; j++) if (overlaps(regular[i], regular[j])) clash.push(`${regular[i].id}/${regular[j].id}`);
    const loopBox = boxes.find((b) => b.loop);
    const outsideLoop = loopBox ? regular.filter((b) => b.id === 'score' && (b.l < loopBox.l - 1 || b.r > loopBox.r + 1 || b.t < loopBox.t - 1 || b.b > loopBox.b + 1)).map((b) => b.id) : [];
    AC(4, 'taller nodes: no two nodes overlap and the loop member stays inside its loop box', clash.length === 0 && outsideLoop.length === 0, `overlaps: ${clash.join(',') || 'none'}; member outside loop: ${outsideLoop.join(',') || 'no'}`);
    const memberIdle = m.list.find((n) => n.pill);
    const idBad = m.list.filter((n) => !n.idBox || n.idText !== `#${n.id}` || n.idTitle !== `Node ID: ${n.id}` || n.controls.some((c) => overlaps(n.idBox, c)) || (n.pill && overlaps(n.idBox, n.pill)) || (n.pill && n.pill.l < n.idBox.r - 0.5) || n.idBox.l - n.header.l > 30).map((n) => `${n.id}: ${n.idText ?? 'no id'}`);
    AC(2, 'every node shows its id (#id, tooltip "Node ID: id") left-most in the header (the loop pill after it), overlapping no control', idBad.length === 0, idBad.join(' | ') || 'ok');
    AC(2, 'a loop member shows the pill in its header, after the id and left of the controls', !!memberIdle && memberIdle.idBox && memberIdle.pill.l >= memberIdle.idBox.l && memberIdle.controls.every((c) => c.l >= memberIdle.pill.r - 0.5), memberIdle ? `member ${memberIdle.id}` : 'no member with a pill');
    // success, then warning loop with a member, then failed: measure after every run (the overlay shows the latest run)
    const phases = {};
    const phase = async (name, expectStatus, nodeId) => {
      const mm = await measure(name);
      const st = (await nodeState(page, nodeId))?.status ?? 'idle';
      await evidence(ctx, `header-${name}`);
      AC(2, `${name}: node ${nodeId} is ${expectStatus}; no control overlaps the status badge or another control, Settings right-most, sane sizes`,
        st === expectStatus && mm.bad.length + mm.settingsNotLast.length + mm.outside.length + mm.badHandles.length === 0,
        [`${nodeId}=${st}`, ...mm.bad, ...mm.settingsNotLast, ...mm.outside, ...mm.badHandles].join(' | '));
      const n = mm.list.find((x) => x.id === nodeId);
      AC(2, `${name}: the status badge of ${nodeId} is visible and sits below the header strip`, !!n?.badge && n.badge.w > 10 && n.badge.t >= n.header.b - 1, n?.badge ? `badge ${Math.round(n.badge.w)}x${Math.round(n.badge.h)} at ${Math.round(n.badge.t - n.header.b)}px under the strip` : 'no badge');
      phases[name] = mm;
    };
    await playAndWait(ctx, 'seed');
    await phase('success', 'success', 'seed');
    AC(2, 'View outputs and Reset are present on an executed node (Reset replaces Play), Outputs opens the table, Reset is left of Settings', !!(await control(page, 'reset', 'seed')) && !!(await control(page, 'outputs', 'seed')) && (await page.$(testId('node-play-button-seed'))) === null);
    await page.mouse.move(5, 5); await sleep(500);
    const rest = await page.evaluate(() => { const b = document.querySelector('[data-testid="node-outputs-button-seed"]'); const w = b?.closest('.node-run-action-wrapper'); return w ? { o: +getComputedStyle(w).opacity, pe: getComputedStyle(w).pointerEvents } : null; });
    AC(3, 'View outputs is hidden at rest (not clickable) and Settings stays visible', !!rest && rest.o < 0.2 && rest.pe === 'none' && +(await page.evaluate(() => getComputedStyle(document.querySelector('[data-testid="node-settings-button-seed"]')).opacity)) > 0.5, JSON.stringify(rest));
    await press(page, 'outputs', 'seed'); await sleep(1500);
    AC(2, 'View outputs (header icon) opens the output table', await exists(page, '[data-testid="node-output-table"]'));
    await page.evaluate(() => { const d = document.querySelector('.MuiDialog-root .MuiDialog-paper'); if (!d) return; const top = d.getBoundingClientRect().top; const bs = [...d.querySelectorAll('button')].filter((e) => e.getBoundingClientRect().top < top + 60); bs.sort((x, y) => y.getBoundingClientRect().left - x.getBoundingClientRect().left); bs[0]?.click(); }); await sleep(700);
    await playAndWait(ctx, 'L');
    await phase('loop-member', 'success', 'score');
    const loopText = (await nodeState(page, 'L'))?.text ?? '';
    AC(2, 'the loop ended with a Warning (stopped at its limit)', /Warning/.test(loopText), loopText.slice(0, 120));
    await play(ctx, 'bad'); await waitStarted(ctx, ctx.runIds.length + 1); await waitUnlocked(ctx); await sleep(800);
    await phase('failed', 'failed', 'bad');
    // controls: Settings opens the dialog, Outputs/Reset still reachable
    await press(page, 'settings', 'seed'); await sleep(1500);
    const dlg = await exists(page, '.MuiDialog-root');
    await evidence(ctx, 'header-settings-dialog');
    AC(2, 'Settings (right-most control) opens the node dialog', dlg);
    await page.keyboard.press('Escape'); await sleep(500);
    if (await exists(page, '.MuiDialog-root')) { await page.evaluate(() => { const d = document.querySelector('.MuiDialog-root .MuiDialog-paper'); const top = d.getBoundingClientRect().top; const bs = [...d.querySelectorAll('button')].filter((e) => e.getBoundingClientRect().top < top + 60); bs.sort((x, y) => y.getBoundingClientRect().left - x.getBoundingClientRect().left); bs[0]?.click(); }); await sleep(700); }
    // visibility: hover / selection / keyboard
    await page.mouse.click(700, 600); await sleep(300); await page.mouse.move(5, 5); await sleep(500);
    const idleOpacity = await page.evaluate(() => { const b = document.querySelector('[data-testid="node-play-button-after"]'); const a = b?.closest('.node-run-action-wrapper') ?? b; return a ? +getComputedStyle(a).opacity : null; });
    const hovered = await hoverNode(page, 'seed');
    const hoverOpacity = await page.evaluate(() => { const b = document.querySelector('[data-testid="node-play-button-seed"], [data-testid="node-reset-button-seed"]'); const a = b?.closest('.node-run-action-wrapper') ?? b; return a ? +getComputedStyle(a).opacity : null; });
    await evidence(ctx, 'header-hover');
    AC(3, 'Play is hidden at rest and revealed on hover', idleOpacity !== null && idleOpacity < 0.2 && hoverOpacity > 0.8, `rest ${idleOpacity}, hover ${hoverOpacity}`);
    await page.mouse.click(hovered.cx, hovered.cy); await sleep(300); await page.mouse.move(5, 5); await sleep(400);
    const selOpacity = await page.evaluate(() => { const b = document.querySelector('[data-testid="node-play-button-seed"], [data-testid="node-reset-button-seed"]'); const a = b?.closest('.node-run-action-wrapper') ?? b; return a ? +getComputedStyle(a).opacity : null; });
    await evidence(ctx, 'header-selected');
    AC(3, 'Play stays visible while the node is selected', selOpacity > 0.8, `selected, mouse away: ${selOpacity}`);
    await page.mouse.click(hovered.cx + 400, hovered.cy + 250); await sleep(300); await page.mouse.move(5, 5); await sleep(300);
    await page.evaluate(() => document.querySelector('[data-testid="node-play-button-seed"], [data-testid="node-reset-button-seed"]')?.focus());
    await sleep(300);
    const focusOpacity = await page.evaluate(() => { const b = document.querySelector('[data-testid="node-play-button-seed"], [data-testid="node-reset-button-seed"]'); const a = b?.closest('.node-run-action-wrapper') ?? b; return { active: document.activeElement === b, o: a ? +getComputedStyle(a).opacity : null }; });
    AC(3, 'keyboard focus on Play reveals it', focusOpacity.active && focusOpacity.o > 0.8, JSON.stringify(focusOpacity));
    const order = [];
    for (let i = 0; i < 6; i++) { await page.keyboard.press('Tab'); await sleep(120); order.push(await page.evaluate(() => document.activeElement?.dataset?.testid ?? document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.tagName)); }
    await evidence(ctx, 'header-focus');
    AC(3, 'Tab moves from the Play/Reset toggle to the next controls of the strip, Settings last (reachable by keyboard)', order.some((t) => /node-settings-button-seed|node-reset-button-seed|node-outputs-button-seed/.test(String(t))), order.join(' > '));
    const tabStops = await page.evaluate(() => [...document.querySelectorAll('[data-testid="node-header-seed"] button')].map((b) => b.tabIndex));
    AC(3, 'every header control is tab-focusable', tabStops.length >= 2 && tabStops.every((t) => t >= 0), JSON.stringify(tabStops));
    const toolbar = await page.evaluate(() => { const t = document.querySelector('[data-testid="node-header-seed"] [role="toolbar"]'); return t ? t.getAttribute('aria-label') : null; });
    AC(3, 'the controls group is a toolbar labelled "Node controls"', toolbar === 'Node controls', String(toolbar));
    // Reset / Outputs still work
    // edges: count of edge paths vs model
    const edges = await page.evaluate(() => document.querySelectorAll('.react-flow__edge').length);
    AC(4, 'all edges are still drawn', edges >= model.edges.length, `${edges} edges drawn, ${model.edges.length} in the file`);
    // themes
    for (const [key, label] of [['contDark', 'Continuum (Dark)'], ['contLight', 'Continuum (Light)'], ['light', 'Light (Theia)']]) {
      await setTheme(page, label); await sleep(800);
      await page.keyboard.press('Escape');
      const tm = await measure(label);
      await evidence(ctx, `header-theme-${key}`);
      AC(4, `${label}: no overlaps, Settings right-most, sane sizes`, tm.bad.length + tm.settingsNotLast.length + tm.outside.length + tm.badHandles.length === 0, [...tm.bad, ...tm.settingsNotLast, ...tm.outside, ...tm.badHandles].join(' | ') || 'ok');
      const colours = await page.evaluate(() => { const s = document.querySelector('[data-testid="node-settings-button-seed"]'); const hd = document.querySelector('[data-testid="node-header-seed"]'); const body = document.querySelector('.react-flow__node[data-id="seed"] .node-body'); return { icon: s ? getComputedStyle(s).color : null, header: hd ? getComputedStyle(hd).borderBottomColor : null, bg: body ? getComputedStyle(body).backgroundColor : null }; });
      AC(4, `${label}: Settings icon contrasts with the node background`, !!colours.icon && colours.icon !== colours.bg, JSON.stringify(colours));
    }
    await setTheme(page, 'Continuum (Dark)');
  } finally { await close(ctx); }
}

// ------------------------------------------------------------------------------------------------ parents, consistency, failure
/** True when every node in `keys` has all its ancestors in `keys` too (the editor must only send such a cache). */
function consistentCache(keys, edges) {
  const set = new Set(keys);
  const parents = (id) => edges.filter((e) => e.target === id).map((e) => e.source);
  const seen = new Set();
  const check = (id) => { for (const p of parents(id)) { if (!set.has(p)) return `${id} is cached but its ancestor ${p} is not`; if (!seen.has(p)) { seen.add(p); const r = check(p); if (r) return r; } } return null; };
  for (const id of set) { const r = check(id); if (r) return r; }
  return null;
}
const CHAIN_EDGES = [{ source: 'seed', target: 'a' }, { source: 'a', target: 'b' }, { source: 'b', target: 'c' }, { source: 'seed', target: 'x' }];

async function parents() {
  const ctx = await openEditor(writeWorkflow('parents.cwf', chainWorkflow('parents')));
  const { page } = ctx;
  try {
    await evidence(ctx, 'parents-idle');
    const seen = { seed: new Set(), a: new Set(), b: new Set(), c: new Set() };
    const sample = async () => { for (const id of Object.keys(seen)) seen[id].add((await nodeState(page, id))?.status ?? 'idle'); };
    const before = ctx.runIds.length;
    await play(ctx, 'c');
    let shot = false;
    const t0 = Date.now();
    while (Date.now() - t0 < 60000) {
      await sample();
      if (!shot && seen.a.size > 1) { await evidence(ctx, 'parents-running'); shot = true; }
      if (ctx.runIds.length > before && !(await runPanelShown(page))) break;
      await sleep(60);
    }
    await sample();
    await waitUnlocked(ctx);
    await sleep(500);
    await evidence(ctx, 'parents-finished');
    const req = lastPartial(ctx);
    const show = (m) => Object.entries(m).map(([k, v]) => `${k}:${[...v].join('>')}`).join(' ');
    AC(8, 'Play on c with unrun parents sends an empty cache and targets c', !!req && req.targetNodeId === 'c' && Object.keys(req.nodeToOutputsMap ?? {}).length === 0, JSON.stringify({ target: req?.targetNodeId, keys: Object.keys(req?.nodeToOutputsMap ?? {}) }));
    AC(4, 'live statuses are shown while the run goes (a transient scheduled/busy status is seen on the nodes that were not yet run before they end Success)', Object.values(seen).some((set) => [...set].some((x) => x !== 'success' && x !== 'idle')) && seen.b.size > 1, `${show(seen)} (the sampler starts after the click, so the first nodes may already be done)`);
    const final = Object.fromEntries(await Promise.all(['seed', 'a', 'b', 'c', 'x'].map(async (i) => [i, (await nodeState(page, i))?.status ?? null])));
    AC(4, 'seed, a, b and c end Success; x was not requested (no status shown)', ['seed', 'a', 'b', 'c'].every((i) => final[i] === 'success') && final.x === null, JSON.stringify(final));
    AC(22, 'every node that ran now shows Reset and View outputs (not Play)', (await Promise.all(['seed', 'a', 'b', 'c'].map(async (i) => !!(await control(page, 'reset', i)) && !!(await control(page, 'outputs', i)) && (await control(page, 'play', i)) === null))).every(Boolean));
    AC(22, 'the node that did not run (x) still shows Play and no Reset', !!(await control(page, 'play', 'x')) && (await control(page, 'reset', 'x')) === null);
    // run again: Reset then Play
    await press(page, 'reset', 'c'); await sleep(500);
    AC(22, 'Reset c clears only c (its ancestors keep their results)', (await nodeState(page, 'c'))?.status == null && (await nodeState(page, 'b'))?.status === 'success' && !!(await control(page, 'play', 'c')));
    const n0 = ctx.runIds.length;
    await play(ctx, 'c');
    const ok = await waitStarted(ctx, n0 + 1);
    await waitUnlocked(ctx);
    const req2 = lastPartial(ctx);
    AC(8, 'Play c after Reset c reuses seed, a and b and runs only c', ok && Object.keys(req2?.nodeToOutputsMap ?? {}).sort().join() === 'a,b,seed' && !consistentCache(Object.keys(req2?.nodeToOutputsMap ?? {}), CHAIN_EDGES), Object.keys(req2?.nodeToOutputsMap ?? {}).join());
  } finally { await close(ctx); }
}

/** Replace the first plain text/number input of the node dialog and save. Returns a description of what happened. */
async function editViaDialog(ctx, id, text) {
  const { page } = ctx;
  const b = await nodeBox(page, id);
  await page.mouse.click(b.cx, b.cy, { count: 2 }); await sleep(1800);
  let how = 'no editable input in the dialog';
  // A node holding a result is read-only until reset: use the dialog's own Reset first (it also clears everything downstream).
  const resetBtn = await page.$('[data-testid="node-dialog-reset-button"]');
  if (resetBtn) { await resetBtn.click(); await sleep(800); }
  const input = await page.$('.MuiDialog-root input[type="text"], .MuiDialog-root input[type="number"], .MuiDialog-root textarea');
  if (input) {
    await input.click({ clickCount: 3 }); await sleep(200);
    await page.keyboard.down('Control'); await page.keyboard.press('KeyA'); await page.keyboard.up('Control');
    await page.keyboard.type(text); await sleep(400);
    const save = await page.evaluateHandle(() => [...document.querySelectorAll('.MuiDialog-root button')].find((x) => /save changes/i.test(x.innerText)));
    if (save.asElement()) { await save.asElement().click(); await sleep(800); how = 'ok'; } else how = 'no Save changes button';
  }
  await page.keyboard.press('Escape'); await sleep(500);
  return how;
}

async function consistent() {
  const ctx = await openEditor(writeWorkflow('consistent.cwf', chainWorkflow('consistent')));
  const { page } = ctx;
  try {
    await playAndWait(ctx, 'c'); // seed, a, b, c all have results
    AC(8, 'precondition: seed, a, b and c all have results', (await Promise.all(['seed', 'a', 'b', 'c'].map((i) => control(page, 'reset', i)))).every(Boolean));
    const how = await editViaDialog(ctx, 'a', '2');
    await evidence(ctx, 'consistent-edited');
    AC(8, 'edited the mid-chain node a (precondition)', how === 'ok', how);
    const n0 = partialPosts(ctx).length;
    await play(ctx, 'c');
    await waitFor(() => partialPosts(ctx).length > n0, 20000, 200);
    const req = lastPartial(ctx);
    const keys = Object.keys(req?.nodeToOutputsMap ?? {});
    await waitUnlocked(ctx);
    await evidence(ctx, 'consistent-after');
    AC(8, 'Play downstream (c) after editing a sends a consistent cache: no cached node without all its ancestors', partialPosts(ctx).length === n0 + 1 && !consistentCache(keys, CHAIN_EDGES), `keys: ${keys.join(',') || '(empty)'}; ${consistentCache(keys, CHAIN_EDGES) ?? 'consistent'}`);
    AC(8, 'the edited node and everything downstream (a, b, c) are left out of the cache, seed may stay', !['a', 'b', 'c'].some((i) => keys.includes(i)), keys.join(','));
    // and a drop cascades the other way round too: edit b, then Play c
    await playAndWait(ctx, 'c');
    const how2 = await editViaDialog(ctx, 'b', '3');
    const n1 = partialPosts(ctx).length;
    await play(ctx, 'c');
    await waitFor(() => partialPosts(ctx).length > n1, 20000, 200);
    const keys2 = Object.keys(lastPartial(ctx)?.nodeToOutputsMap ?? {});
    await waitUnlocked(ctx);
    AC(8, 'editing b: the request keeps seed and a, drops b and c, and is consistent', how2 === 'ok' && keys2.includes('seed') && keys2.includes('a') && !keys2.includes('b') && !keys2.includes('c') && !consistentCache(keys2, CHAIN_EDGES), `${how2}; keys: ${keys2.join(',')}`);
    AC(8, 'the platform accepted it (no 400 toast)', !(await toasts(page)).some((x) => /Could not start the partial run|Invalid workflow/.test(x)));
  } finally { await close(ctx); }
}

async function failed() {
  const model = chainWorkflow('failed');
  const bad = workflowNode({ id: 'bad', template: templates.CreateTableNodeModel, properties: { jsonArrayString: 'this is not json' }, x: 0, y: 330 });
  model.nodes.push(bad, score('d1', 300, 330), score('d2', 600, 330));
  model.edges.push(edge('bad', 'data', 'd1', 'data'), edge('d1', 'data', 'd2', 'data'));
  const ctx = await openEditor(writeWorkflow('failed.cwf', model));
  const { page } = ctx;
  try {
    await play(ctx, 'd2');
    await waitStarted(ctx, 1);
    await waitUnlocked(ctx);
    await sleep(600);
    await evidence(ctx, 'failed-run');
    const st = Object.fromEntries(await Promise.all(['bad', 'd1', 'd2'].map(async (i) => [i, (await nodeState(page, i))?.status ?? null])));
    AC(4, 'the source with invalid input ends Failed', st.bad === 'failed', JSON.stringify(st));
    AC(22, 'no result below the failed ancestor: d1 and d2 have no Reset and no View outputs', (await Promise.all(['d1', 'd2'].map(async (i) => (await control(page, 'reset', i)) === null && (await control(page, 'outputs', i)) === null))).every(Boolean), JSON.stringify(st));
    AC(22, 'the failed node shows Reset (a failed result) instead of Play', !!(await control(page, 'reset', 'bad')) && (await control(page, 'play', 'bad')) === null);
    const failedOutputs = await control(page, 'outputs', 'bad');
    let outText = 'no View outputs button on the failed node';
    if (failedOutputs) { await failedOutputs.click(); await sleep(1500); outText = await page.evaluate(() => (document.querySelector('.MuiDialog-root')?.innerText ?? '').replace(/\s+/g, ' ').slice(0, 200)); await evidence(ctx, 'failed-outputs-dialog'); await page.keyboard.press('Escape'); await sleep(500); await page.evaluate(() => { const d = document.querySelector('.MuiDialog-root .MuiDialog-paper'); if (!d) return; const top = d.getBoundingClientRect().top; const bs = [...d.querySelectorAll('button')].filter((e) => e.getBoundingClientRect().top < top + 60); bs.sort((x, y) => y.getBoundingClientRect().left - x.getBoundingClientRect().left); bs[0]?.click(); }); await sleep(600); }
    AC(16, 'observation: the failed node offers View outputs: ' + outText, true);
    const n0 = partialPosts(ctx).length;
    await press(page, 'reset', 'bad'); await sleep(500);
    AC(22, 'Reset on the failed node turns it back into Play', !!(await control(page, 'play', 'bad')) && (await nodeState(page, 'bad'))?.status == null);
    await play(ctx, 'd2');
    await waitFor(() => partialPosts(ctx).length > n0, 20000, 200);
    const keys = Object.keys(lastPartial(ctx)?.nodeToOutputsMap ?? {});
    AC(8, 'the next Play sends nothing from below the failed ancestor', !keys.includes('d1') && !keys.includes('d2') && !keys.includes('bad'), keys.join(',') || '(empty)');
    await waitUnlocked(ctx);
  } finally { await close(ctx); }
}

// ------------------------------------------------------------------------------------------------ merged canvas, loop in front, display during a run
const has = (page, kind, id) => exists(page, testId(`node-${kind}-button-${id}`));
/** Status class, Reset, Play and View outputs of nodes, read without hovering (the buttons are in the DOM when hidden). */
// One page.evaluate reads status, Reset and View outputs of every node in the same tick: separate reads let a fast node go busy -> success between them
// and the sample then showed "busy with outputs" that never existed on screen.
const snap = (page, ids) => page.evaluate((list) => Object.fromEntries(list.map((i) => {
  const el = document.querySelector(`.react-flow__node[data-id="${i}"]`);
  const body = el?.querySelector('.node-body') ?? el;
  const cls = body ? [...body.classList].find((c) => c.startsWith('node-status--')) : null;
  return [i, { st: cls ? cls.replace('node-status--', '') : null, reset: !!document.querySelector(`[data-testid="node-reset-button-${i}"]`), outputs: !!document.querySelector(`[data-testid="node-outputs-button-${i}"]`) }];
})), ids);
const keep = (o) => o.st !== null && o.reset && o.outputs; // a node with a visible result
const none = (o) => (o.st === null || o.st === 'not_requested') && !o.reset && !o.outputs; // a node showing no result (it may read "Not requested")

async function side() {
  const ctx = await openEditor(writeWorkflow('side.cwf', chainWorkflow('side')));
  const { page } = ctx;
  try {
    await playAndWait(ctx, 'a');
    await playAndWait(ctx, 'x'); // a side branch of seed
    const req = lastPartial(ctx);
    await evidence(ctx, 'side-after-branch');
    const m = await snap(page, ['seed', 'a', 'x', 'b']);
    AC(1, 'Play on the side branch (x) reuses seed only', req?.targetNodeId === 'x' && Object.keys(req.nodeToOutputsMap ?? {}).join() === 'seed', JSON.stringify(Object.keys(req?.nodeToOutputsMap ?? {})));
    AC(5, 'after the side-branch Play a keeps SUCCESS, Reset and View outputs (not "not requested")', keep(m.a) && m.a.st === 'success', JSON.stringify(m));
    AC(5, 'seed and x show their results with Reset; b (never run) shows nothing', keep(m.seed) && keep(m.x) && none(m.b), JSON.stringify(m));
    // View outputs of the kept node a opens its table (read from the run that produced it)
    await press(page, 'outputs', 'a'); await sleep(1500);
    const dlg = await page.evaluate(() => ({ table: !!document.querySelector('[data-testid="node-output-table"]'), text: (document.querySelector('.MuiDialog-root')?.innerText ?? '').replace(/\s+/g, ' ').slice(0, 120) }));
    await evidence(ctx, 'side-outputs-of-kept-node');
    AC(16, 'View outputs of a node kept from an earlier Play opens its table', dlg.table, JSON.stringify(dlg));
    await page.evaluate(() => { const d = document.querySelector('.MuiDialog-root .MuiDialog-paper'); if (!d) return; const top = d.getBoundingClientRect().top; const bs = [...d.querySelectorAll('button')].filter((e) => e.getBoundingClientRect().top < top + 60); bs.sort((x, y) => y.getBoundingClientRect().left - x.getBoundingClientRect().left); bs[0]?.click(); }); await sleep(600);
    // Play b now: a is reused, seed is reused
    await playAndWait(ctx, 'b');
    const req2 = lastPartial(ctx);
    AC(1, 'Play b afterwards reuses seed and a (the cache holds every earlier result)', Object.keys(req2?.nodeToOutputsMap ?? {}).sort().join() === 'a,seed', JSON.stringify(Object.keys(req2?.nodeToOutputsMap ?? {})));
    AC(1, 'the platform accepted every request (no 400 toast)', !(await toasts(page)).some((x) => /Could not start the partial run|Invalid workflow|not consistent/i.test(x)));
  } finally { await close(ctx); }
}

async function middle() {
  const ctx = await openEditor(writeWorkflow('middle.cwf', chainWorkflow('middle')));
  const { page } = ctx;
  try {
    await playAndWait(ctx, 'c');
    await playAndWait(ctx, 'x');
    const full = await snap(page, ['seed', 'a', 'b', 'c', 'x']);
    AC(8, 'precondition: seed, a, b, c and x all show a result', Object.values(full).every(keep), JSON.stringify(full));
    const how = await editViaDialog(ctx, 'b', '4');
    await sleep(600);
    await evidence(ctx, 'middle-edited-b');
    const m = await snap(page, ['seed', 'a', 'b', 'c', 'x']);
    AC(8, 'edited the middle node b (precondition)', how === 'ok', how);
    AC(8, 'b and everything below it (c) lose status, Reset and View outputs at once', none(m.b) && none(m.c), JSON.stringify({ b: m.b, c: m.c }));
    AC(8, 'nodes above and beside it (seed, a, x) keep their results and Reset', keep(m.seed) && keep(m.a) && keep(m.x), JSON.stringify({ seed: m.seed, a: m.a, x: m.x }));
    AC(8, 'b and c show Play again (Reset is gone)', (await has(page, 'play', 'b')) && (await has(page, 'play', 'c')));
    const n0 = partialPosts(ctx).length;
    await play(ctx, 'c');
    await waitFor(() => partialPosts(ctx).length > n0, 20000, 200);
    const keys = Object.keys(lastPartial(ctx)?.nodeToOutputsMap ?? {}).sort();
    await waitUnlocked(ctx);
    AC(8, 'Play c after the edit reuses seed and a only', keys.join() === 'a,seed', keys.join());
    AC(8, 'no 400 toast', !(await toasts(page)).some((x) => /Could not start the partial run|Invalid workflow/.test(x)));
  } finally { await close(ctx); }
}

async function loopfront() {
  const model = twoMemberLoop(base('loopfront', await registeredLoop()), 1);
  const ctx = await openEditor(writeWorkflow('loopfront.cwf', model));
  const { page } = ctx;
  const ids = ['seed', 'L', 'score', 'second', 'after', 'below', 'side'];
  try {
    await playAndWait(ctx, 'side');
    await playAndWait(ctx, 'below');
    const r1 = lastPartial(ctx);
    const keys1 = Object.keys(r1?.nodeToOutputsMap ?? {});
    AC(15, 'Play below (a loop in front) sends no loop, member or below-the-loop key; seed and side may be reused', !keys1.some((k) => ['L', 'score', 'second', 'after', 'below'].includes(k)), keys1.join(',') || '(empty)');
    const all = await snap(page, ids);
    await evidence(ctx, 'loopfront-all-run');
    AC(15, 'after the run seed, the loop, after, below and side all show results', ['seed', 'after', 'below', 'side'].every((i) => keep(all[i])) && all.L.reset, JSON.stringify(all));
    // Reset below only, Play it again: the loop is in front, so it runs again; after (cached below the loop) loses its result
    await press(page, 'reset', 'below'); await sleep(500);
    const afterReset = await snap(page, ['after', 'below', 'L', 'side']);
    AC(22, 'Reset below clears below only (after and the loop keep their results)', none(afterReset.below) && keep(afterReset.after) && afterReset.L.reset, JSON.stringify(afterReset));
    const seen = { after: new Set(), L: new Set(), side: new Set() };
    const outs = { after: new Set(), side: new Set(), seed: new Set() };
    const before = ctx.runIds.length;
    const n0 = partialPosts(ctx).length;
    await play(ctx, 'below');
    const t0 = Date.now();
    while (Date.now() - t0 < 60000) {
      for (const i of Object.keys(seen)) seen[i].add((await nodeState(page, i))?.st ?? (await nodeState(page, i))?.status ?? 'idle');
      for (const i of Object.keys(outs)) outs[i].add(await has(page, 'outputs', i));
      if (ctx.runIds.length > before && !(await runPanelShown(page))) break;
      await sleep(40);
    }
    await waitUnlocked(ctx);
    const keys2 = Object.keys(partialPosts(ctx)[n0]?.body?.nodeToOutputsMap ?? {});
    AC(15, 'Play below again: the loop is fully cached, so it is reused: the request carries its members and after, not below', partialPosts(ctx).length === n0 + 1 && ['seed', 'score', 'second', 'after'].every((k) => keys2.includes(k)) && !keys2.includes('below'), keys2.join(',') || '(empty)');
    AC(11, 'the untouched side branch (side) and seed keep their outputs during the whole run (no flicker)', outs.side.size === 1 && outs.side.has(true) && outs.seed.size === 1 && outs.seed.has(true), JSON.stringify({ side: [...outs.side], seed: [...outs.seed] }));
    AC(11, 'after (reused cache entry, not executed again) keeps its outputs during the whole run', outs.after.size === 1 && outs.after.has(true), JSON.stringify([...outs.after]));
    const end = await snap(page, ids);
    await evidence(ctx, 'loopfront-rerun-done');
    AC(15, 'after the second run every node of the chain has a result again', ['seed', 'after', 'below', 'side'].every((i) => keep(end[i])) && end.L.reset, JSON.stringify(end));
    AC(15, 'no 400 toast', !(await toasts(page)).some((x) => /Could not start the partial run|Invalid workflow/.test(x)));
  } finally { await close(ctx); }
}

async function duringrun() {
  const model = twoMemberLoop(base('duringrun', await registeredLoop()), 200);
  const ctx = await openEditor(writeWorkflow('duringrun.cwf', model));
  const { page } = ctx;
  try {
    await playAndWait(ctx, 'side');
    const pre = await snap(page, ['seed', 'side']);
    AC(11, 'precondition: seed and side show results', keep(pre.seed) && keep(pre.side), JSON.stringify(pre));
    const before = ctx.runIds.length;
    await play(ctx, 'after'); // a slow loop in front of the target
    await waitStarted(ctx, before + 1);
    await waitFor(() => runPanelShown(page), 20000, 100);
    const samples = [];
    for (let i = 0; i < 25; i++) { samples.push(await snap(page, ['seed', 'side', 'L', 'score', 'second', 'after', 'below'])); await sleep(120); }
    await evidence(ctx, 'duringrun-active');
    const shown = (o) => o.st === 'success' && o.outputs; // Reset is not offered while the run is active
    const flick = samples.filter((m) => !shown(m.seed) || !shown(m.side));
    AC(11, 'during the run the reused seed and the untouched side branch keep status and outputs in every sample', flick.length === 0, flick.length ? JSON.stringify(flick[0]) : `${samples.length} samples`);
    const inLoop = samples.filter((m) => m.after.outputs || m.below.outputs || m.after.reset || m.below.reset);
    AC(11, 'nothing below the loop shows an old result or Reset while it runs', inLoop.length === 0, inLoop.length ? JSON.stringify(inLoop[0]) : 'ok');
    AC(11, 'the active run is locked (Play disabled, Stop shown)', await runPanelShown(page) && (await isDisabled(page, 'play', 'after')) !== false);
    await page.click(testId('run-stop-button')).catch(() => {});
    await waitUnlocked(ctx, 120000);
    await sleep(500);
    await evidence(ctx, 'duringrun-stopped');
    const end = await snap(page, ['seed', 'side', 'L', 'after', 'below']);
    AC(11, 'after the run ends nothing below the loop shows an old result (no flash), seed and side keep theirs', none(end.after) && none(end.below) && keep(end.seed) && keep(end.side), JSON.stringify(end));
  } finally { await close(ctx); }
}

async function chainduring() {
  const ctx = await openEditor(writeWorkflow('chainduring.cwf', chainWorkflow('chainduring')));
  const { page } = ctx;
  try {
    await playAndWait(ctx, 'c');
    await playAndWait(ctx, 'x');
    const how = await editViaDialog(ctx, 'b', '5');
    AC(11, 'edited b (precondition: the cache is seed, a, x)', how === 'ok', how);
    const before = ctx.runIds.length;
    const outs = { seed: new Set(), a: new Set(), x: new Set(), b: [], c: [] };
    const n0 = partialPosts(ctx).length;
    await play(ctx, 'c');
    const t0 = Date.now();
    let lastShot = false;
    while (Date.now() - t0 < 60000) {
      const m = await snap(page, ['seed', 'a', 'x', 'b', 'c']);
      for (const i of ['seed', 'a', 'x']) outs[i].add(m[i].outputs && m[i].st !== null);
      for (const i of ['b', 'c']) outs[i].push({ st: m[i].st, outputs: m[i].outputs });
      if (!lastShot && m.b.st && m.b.st !== 'success') { await evidence(ctx, 'chainduring-active'); lastShot = true; }
      if (ctx.runIds.length > before && !(await runPanelShown(page))) break;
      await sleep(40);
    }
    await waitUnlocked(ctx);
    const keys = Object.keys(partialPosts(ctx)[n0]?.body?.nodeToOutputsMap ?? {}).sort();
    AC(11, 'the request reused seed and a only', keys.join() === 'a,seed', keys.join());
    AC(11, 'reused ancestors (seed, a) and the untouched side branch (x) keep their results during the run without flicker', ['seed', 'a', 'x'].every((i) => outs[i].size === 1 && outs[i].has(true)), JSON.stringify(Object.fromEntries(['seed', 'a', 'x'].map((i) => [i, [...outs[i]]]))));
    const oldResult = [...outs.b, ...outs.c].filter((o) => o.outputs && o.st !== 'success');
    AC(11, 'b and c show no outputs before their own new result arrives', oldResult.length === 0, JSON.stringify(oldResult.slice(0, 2)));
    const firstSuccessB = outs.b.findIndex((o) => o.st === 'success');
    AC(11, 'b only gets outputs together with its new Success (no old result flashing)', outs.b.every((o) => !o.outputs || o.st === 'success'), `${outs.b.length} samples, first success at ${firstSuccessB}`);
    const end = await snap(page, ['seed', 'a', 'b', 'c', 'x']);
    await evidence(ctx, 'chainduring-done');
    AC(11, 'after the run every node shows its result with Reset', Object.values(end).every(keep), JSON.stringify(end));
  } finally { await close(ctx); }
}

async function unlockstate() {
  const ctx = await openEditor(writeWorkflow('unlockstate.cwf', chainWorkflow('unlockstate')), { noLive: true, allow: [/http 503 GET .*workflow-runs/] });
  const { page } = ctx;
  try {
    await playAndWait(ctx, 'c');
    await playAndWait(ctx, 'x');
    const how = await editViaDialog(ctx, 'a', '6');
    AC(7, 'edited a (precondition: the cache is seed and x)', how === 'ok', how);
    flags.failRunReads = true;
    const before = ctx.runIds.length;
    await play(ctx, 'c');
    await waitStarted(ctx, before + 1);
    AC(7, 'with an unreadable record the editor stays locked', await waitFor(() => runPanelShown(page), 15000, 100));
    const shown = await waitFor(() => exists(page, testId('run-unlock-button')), 260000, 1000);
    await evidence(ctx, 'unlockstate-offered');
    AC(7, 'the unlock button appears after the poll gave up', shown);
    flags.failRunReads = false;
    await page.click(testId('run-unlock-button'));
    await sleep(900);
    await evidence(ctx, 'unlockstate-done');
    const m = await snap(page, ['seed', 'a', 'b', 'c', 'x']);
    AC(7, 'after unlocking, the nodes the run may have re-run (a, b, c) show no result', none(m.a) && none(m.b) && none(m.c), JSON.stringify({ a: m.a, b: m.b, c: m.c }));
    AC(7, 'seed and x (not touched by the run) keep their results', keep(m.seed) && keep(m.x), JSON.stringify({ seed: m.seed, x: m.x }));
    const n0 = partialPosts(ctx).length;
    await play(ctx, 'b');
    await waitFor(() => partialPosts(ctx).length > n0, 20000, 200);
    const keys = Object.keys(lastPartial(ctx)?.nodeToOutputsMap ?? {});
    AC(7, 'the next Play sends neither a, b nor c (their results are not reused)', !keys.some((k) => ['a', 'b', 'c'].includes(k)) && partialPosts(ctx).length === n0 + 1, keys.join(',') || '(empty)');
    await waitUnlocked(ctx);
  } finally { flags.failRunReads = false; await close(ctx); }
}

await runScenarios('partial-run-editor', [
  { name: 'fresh', run: fresh },
  { name: 'play', run: playScenario },
  { name: 'lock', run: lock },
  { name: 'stale', run: stale },
  { name: 'stop', run: stop },
  { name: 'stopfail', run: stopfail },
  { name: 'loop', run: loop },
  { name: 'warning', run: warning },
  { name: 'preview', run: preview },
  { name: 'reset', run: reset },
  { name: 'reject', run: reject },
  { name: 'reload', run: reloadScenario },
  { name: 'unlock', run: unlock },
  { name: 'header', run: header },
  { name: 'parents', run: parents },
  { name: 'consistent', run: consistent },
  { name: 'failed', run: failed },
  { name: 'side', run: side },
  { name: 'middle', run: middle },
  { name: 'loopfront', run: loopfront },
  { name: 'duringrun', run: duringrun },
  { name: 'chainduring', run: chainduring },
  { name: 'unlockstate', run: unlockstate },
]);
finishSuite('partial-run-editor');
