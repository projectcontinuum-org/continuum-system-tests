// Shared helpers for the browser (puppeteer) suites in suites/ui/. Not a suite itself.
//
// Env: WORKBENCH_URL (default http://127.0.0.1:3002), API_SERVER_URL (default http://127.0.0.1:8080),
// CREDENTIALS_URL (default http://127.0.0.1:8083), PUPPETEER_PATH (module dir of puppeteer),
// SHOT_DIR (where screenshots go; default ./screenshots), PASSTHROUGH=1 (the workbench already sits behind proxy.mjs),
// ONLY=<scenario>[,<scenario>...] (one suite; an unknown name is an error), NETLOG=<regex> (log matching API responses, NETFULL=1 for full bodies).
//
// The workbench reaches the platform through same-origin paths `/api-server/...` and `/credentials-manager/...`
// (an ingress or the compose nginx rewrites them in a real deployment). A bare `theia start` has no such proxy, so `launch` answers
// those paths itself by forwarding them to the stack from `make up` (request interception in the test browser only;
// nothing in the product is touched).
//
// Every suite runs its scenarios through `runScenarios` and ends with `finishSuite`. They give all suites the same
// strict ONLY handling and fail a scenario whose browser logged an unexpected console error or HTTP 4xx/5xx
// (the allow-list is in browser-errors.mjs).
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { resolveOnly } from './only.mjs';
import { isDuplicateOfHttpEntry, unexpectedBrowserErrors } from './browser-errors.mjs';
import { toWorkbenchPath, uiTmpRoot, WORKBENCH_WORKSPACE_ROOT } from './workspace.mjs';

export const WORKBENCH_URL = process.env.WORKBENCH_URL || 'http://127.0.0.1:3002';
export const API = process.env.API_SERVER_URL || 'http://127.0.0.1:8080';
export const CRED = process.env.CREDENTIALS_URL || 'http://127.0.0.1:8083';
export const SHOT_DIR = process.env.SHOT_DIR || path.resolve('screenshots');
const PPATH = process.env.PUPPETEER_PATH || '../../../.factory/tools/node_modules/puppeteer';
export const puppeteer = createRequire(import.meta.url)(path.resolve(path.dirname(new URL(import.meta.url).pathname), PPATH));
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
fs.mkdirSync(SHOT_DIR, { recursive: true });

export const results = [];
/**
 * Test switches read by the platform proxy: failValidate makes `*validat*` calls answer 503 (simulates an unreachable validation service);
 * failRunReads makes `GET /workflow-runs/<id>` (one run record, not the list) answer 503 (simulates an unreadable run record);
 * failTerminate makes `POST /workflow/<id>/terminate` answer 404 "Workflow not found" (simulates a run the platform no longer knows).
 */
export const flags = { failValidate: false, failRunReads: false, failTerminate: false };
export function record(ac, name, ok, detail = '') {
  results.push({ ac, name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${ac}  ${name}${detail ? '  -- ' + detail : ''}`);
}

/** Console errors and error responses of every browser launched during the current scenario; `recordBrowserErrors` turns them into one check. */
const sessionErrors = [];

/**
 * Start a headless browser with the platform proxy. Console errors, uncaught page errors and HTTP 4xx/5xx responses are
 * collected in `errs` and in the scenario's error check. `allow` lists patterns for errors this browser provokes on purpose.
 * `height` is the viewport height in css px: the Workflow Runs tree renders only the rows in view, so scenarios that count rows
 * in a long tree ask for a tall viewport.
 * `intercept(req, url)` (optional) sees every request first and returns true once it has answered, continued or aborted that request itself; a scenario
 * uses it to control or delay what the platform answers. Another `page.on('request')` listener must not answer requests: the page is in request
 * interception mode, and a second answer for the same request throws.
 */
export async function launch({ allow = [], height = 1000, intercept } = {}) {
  const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox'], defaultViewport: { width: 1700, height } });
  const page = await browser.newPage();
  const errs = [];
  const note = (msg) => { errs.push(msg); sessionErrors.push({ msg, allow }); };
  page.on('pageerror', (e) => note('pageerror ' + e.message.split('\n')[0].slice(0, 200)));
  page.on('console', (m) => {
    const text = m.text().split('\n')[0].slice(0, 200);
    if (m.type() === 'error' && !isDuplicateOfHttpEntry(text)) note('console ' + text);
  });
  page.on('response', (r) => {
    if (r.status() < 400) return;
    // The validation outage a scenario simulates (flags.failValidate) is not an error of the workbench.
    if (flags.failValidate && r.status() === 503 && /validat/i.test(r.url())) return;
    note(`http ${r.status()} ${r.request().method()} ${r.url().slice(0, 140)}`);
  });
  if (process.env.NETLOG) page.on('response', async (r) => { if (new RegExp(process.env.NETLOG, 'i').test(r.url())) console.log('NET', r.status(), r.request().method(), r.url(), (await r.text().catch(() => '')).slice(0, 300), '| REQ', (process.env.NETFULL ? (r.request().postData() || '') : (r.request().postData() || '').slice(0, 200))); });
  const wb = new URL(WORKBENCH_URL);
  await page.setRequestInterception(true);
  page.on('request', async (req) => {
    const u = new URL(req.url());
    if (intercept && await intercept(req, u)) return;
    if (flags.failValidate && u.pathname.startsWith('/api-server/') && /validat/i.test(u.pathname)) {
      return req.respond({ status: 503, body: 'unavailable' });
    }
    if (flags.failTerminate && req.method() === 'POST' && /^\/api-server\/api\/v1\/workflow\/[^/]+\/terminate$/.test(u.pathname)) {
      return req.respond({ status: 404, contentType: 'application/json', body: JSON.stringify({ title: 'Not Found', status: 404, detail: 'Workflow not found', instance: u.pathname.replace('/api-server', '') }) });
    }
    if (flags.failRunReads && req.method() === 'GET' && /^\/api-server\/api\/v1\/workflow-runs\/[^/]+$/.test(u.pathname)) {
      return req.respond({ status: 503, body: 'unavailable' });
    }
    if (process.env.PASSTHROUGH) return req.continue();
    const m = u.pathname.match(/^\/(api-server|credentials-manager)(\/.*)$/);
    if (!m || u.host !== wb.host) return req.continue();
    const target = (m[1] === 'api-server' ? API : CRED) + m[2] + u.search;
    try {
      const h = { ...req.headers() };
      for (const k of ['host', 'origin', 'referer', 'content-length']) delete h[k];
      const r = await fetch(target, { method: req.method(), headers: h, body: ['GET', 'HEAD'].includes(req.method()) ? undefined : req.postData() });
      const body = Buffer.from(await r.arrayBuffer());
      const rh = {};
      r.headers.forEach((v, k) => { if (!['content-encoding', 'transfer-encoding', 'content-length'].includes(k)) rh[k] = v; });
      req.respond({ status: r.status, headers: rh, body });
    } catch (e) { req.respond({ status: 502, body: String(e) }); }
  });
  return { browser, page, errs };
}

export const shot = (page, name) => page.screenshot({ path: path.join(SHOT_DIR, name + '.png') });

/** Turn the errors collected since the last call into one check named after `scope`, then reset. */
export function recordBrowserErrors(scope) {
  const unexpected = sessionErrors.filter((e) => unexpectedBrowserErrors([e.msg], e.allow).length).map((e) => e.msg);
  const counts = new Map();
  for (const e of unexpected) counts.set(e, (counts.get(e) || 0) + 1);
  record('Browser', `${scope}: no unexpected browser console errors or HTTP 4xx/5xx responses`, unexpected.length === 0,
    [...counts].slice(0, 6).map(([e, n]) => `${n}x ${e}`).join(' | '));
  sessionErrors.length = 0;
}

/**
 * Run the scenarios selected by ONLY (comma list; an unknown name exits 1), in order. A scenario that throws is
 * recorded as a failed check, and each scenario gets one browser-error check.
 * @param {string} suite
 * @param {{ name: string, run: () => Promise<unknown>, requires?: string[] }[]} scenarios
 */
export async function runScenarios(suite, scenarios) {
  const { selected, error } = resolveOnly(process.env.ONLY, scenarios.map((s) => s.name), Object.fromEntries(scenarios.map((s) => [s.name, s.requires ?? []])));
  if (error) { console.error(`${suite}: ${error}`); process.exit(1); }
  const crashed = new Set();
  for (const s of scenarios.filter((x) => selected.includes(x.name))) {
    const brokenPrerequisite = (s.requires ?? []).find((name) => crashed.has(name));
    if (brokenPrerequisite) {
      record('Scenario', `${s.name} not run: its prerequisite scenario "${brokenPrerequisite}" crashed before producing the data it needs (see the "${brokenPrerequisite} crashed" failure above)`, false, '');
      crashed.add(s.name);
      continue;
    }
    sessionErrors.length = 0;
    console.log(`--- ${suite}: ${s.name}`);
    try { await s.run(); } catch (e) {
      crashed.add(s.name);
      record('Scenario', `${s.name} crashed`, false, String(e.stack || e).split('\n').slice(0, 3).join(' | '));
    }
    recordBrowserErrors(s.name);
  }
}

/** Print the total and exit: 1 when a check failed or no check ran at all. */
export function finishSuite(suite) {
  const bad = results.filter((r) => !r.ok);
  console.log(`\n${suite}: ${results.length - bad.length}/${results.length} passed`);
  process.exit(bad.length || !results.length ? 1 : 0);
}

/** Loops narrower than about 700 css px drop the condition chip and the CEL-only badge from their header; a test that reads them must use a loop at least this wide. */
export const FULL_HEADER_LOOP_WIDTH = 900;
export function widenLoop(loop, width = FULL_HEADER_LOOP_WIDTH, height = loop.height) {
  Object.assign(loop, { width, height, style: { ...(loop.style ?? {}), width, height } });
  return loop;
}

/**
 * Switch the Theia colour theme through the command palette (the user's path); resolves when <body> class changes.
 * The theme is picked by clicking its row, not by typing its name: typing a filter into Theia's theme list makes Theia itself
 * throw "Cannot read properties of undefined (reading 'id')" for every keystroke that leaves the list without an active item.
 */
export async function setTheme(page, label) {
  const before = await page.evaluate(() => document.body.className);
  await page.keyboard.press('F1'); await sleep(700);
  await page.keyboard.type('Preferences: Color Theme'); await sleep(900);
  await page.keyboard.press('Enter'); await sleep(1200);
  const rows = await page.$$('.quick-input-list .monaco-list-row');
  let clicked = false;
  for (const r of rows) {
    const t = await r.evaluate((e) => e.innerText.split('\n')[0].trim());
    if (t.startsWith(label)) { const bx = await r.boundingBox(); await page.mouse.click(bx.x + 60, bx.y + bx.height / 2); clicked = true; break; }
  }
  if (!clicked) { await shot(page, 'x-theme-not-offered'); throw new Error('theme not offered: ' + label + ' rows=' + rows.length); }
  await sleep(1500);
  const after = await page.evaluate(() => document.body.className);
  return { before, after, changed: before !== after };
}

/** Click a tab of the right-hand side bar by its label ("Node Explorer", "Workflow Runs"). */
export async function openSideTab(page, label) {
  const at = await page.evaluate((l) => {
    const tab = [...document.querySelectorAll('.lm-TabBar-tab')].find((e) => {
      const r = e.getBoundingClientRect();
      return e.querySelector('.lm-TabBar-tabLabel')?.innerText.trim() === l && r.width > 0 && r.y + r.height < window.innerHeight - 40;
    });
    const r = tab?.getBoundingClientRect();
    return r && { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  }, label);
  if (!at) throw new Error(`side bar tab not found: ${label}`);
  await page.mouse.click(at.x, at.y);
}

/** A fresh workspace under docker/example-workflows/.ui-test-tmp (the folder the compose workbench mounts), never under the host's /tmp. */
export function makeWorkspace(runId, kind = 'loops') {
  const root = uiTmpRoot();
  fs.mkdirSync(root, { recursive: true });
  return fs.mkdtempSync(path.join(root, `systest-${runId}-${kind}-`));
}

/** The path the workbench uses for a workspace made by `makeWorkspace` (the container path when the workbench runs in Docker). */
export const workbenchPath = (hostDir) => toWorkbenchPath(hostDir);

/** Delete a workspace; the workbench may have added root-owned files, so a failure is reported, not thrown. */
export function removeWorkspace(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { console.warn(`could not remove ${dir}: ${e.message}`); }
}

/** Open `file` (a file at the workspace root) from the Explorer tree. A fast click does not select the row, so move, press and release slowly. */
async function openFromExplorer(page, file) {
  await page.keyboard.press('Escape'); await sleep(500);
  await page.evaluate(() => { [...document.querySelectorAll('button')].find((x) => x.innerText.includes('Yes, I trust'))?.click(); });
  await openSideTab(page, 'Explorer').catch(() => page.mouse.click(23, 55));
  const listed = await waitFor(() => page.evaluate((f) => !![...document.querySelectorAll('.theia-TreeNode')].find((e) => e.innerText.trim() === f), file), 30000, 500);
  if (!listed) throw new Error(`"${file}" is not listed in the Explorer`);
  const h = await page.evaluateHandle((f) => [...document.querySelectorAll('.theia-TreeNode')].find((e) => e.innerText.trim() === f), file);
  const bx = await h.asElement().boundingBox();
  await page.mouse.move(bx.x + 40, bx.y + bx.height / 2);
  await sleep(500);
  await page.mouse.down(); await sleep(80); await page.mouse.up();
  await sleep(1000);
  await page.keyboard.press('Enter');
  await sleep(1500);
}

/** Open the workspace folder, trust it, and open `file` (Ctrl+P) until the React Flow canvas shows. */
export async function openWorkflow(page, dir, file, { settle = 2500 } = {}) {
  await page.goto(WORKBENCH_URL + '/#' + workbenchPath(dir), { waitUntil: 'networkidle2', timeout: 90000 });
  await sleep(6000);
  await page.evaluate(() => { [...document.querySelectorAll('button')].find((x) => x.innerText.includes('Yes, I trust'))?.click(); });
  await sleep(2500);
  await page.keyboard.down('Control'); await page.keyboard.press('KeyP'); await page.keyboard.up('Control');
  await sleep(800);
  await page.keyboard.type(file);
  await sleep(1200);
  await page.keyboard.press('Enter');
  try {
    // Quick open lists nothing for the git-ignored .ui-test-tmp folder on a workbench running on the host: fall back to the Explorer.
    const quick = await page.waitForSelector('.react-flow', { timeout: 15000 }).then(() => true, () => false);
    if (!quick) { await openFromExplorer(page, file); await page.waitForSelector('.react-flow', { timeout: 40000 }); }
  } catch (cause) {
    throw new Error(`"${file}" did not open in the workbench at ${WORKBENCH_URL} (workspace ${workbenchPath(dir)}). The suites write their workflows to docker/example-workflows/.ui-test-tmp, which the workbench must see as ${WORKBENCH_WORKSPACE_ROOT}: a Docker workbench mounts that folder there; a workbench on the host needs WORKBENCH_WORKSPACE_ROOT=<absolute path of docker/example-workflows> (see the README, "Browser (UI) suites"). Cause: ${cause.message}`);
  }
  if (settle) await sleep(settle);
}

/** Open the Node Explorer (right side bar) and expand "Flow Control". */
export async function openPalette(page) {
  await openSideTab(page, 'Node Explorer');
  await sleep(2500);
  const h = await page.evaluateHandle(() => [...document.querySelectorAll('.theia-TreeNode')].find((e) => e.innerText.trim() === 'Flow Control'));
  const bx = await h.asElement().boundingBox();
  await page.mouse.click(bx.x + 40, bx.y + 8);
  await sleep(1200);
}

/** Drag a palette entry (by its label) onto canvas screen position (x, y). The palette uses mouse tracking, not HTML5 DnD. */
export async function dragFromPalette(page, label, x, y) {
  // A leftover text selection turns the next mouse-down into a native text drag, which swallows the mouse events.
  await page.evaluate(() => window.getSelection()?.removeAllRanges());
  const h = await page.evaluateHandle((t) => [...document.querySelectorAll('.theia-TreeNode')].find((e) => e.innerText.trim() === t), label);
  const bx = await h.asElement().boundingBox();
  await page.mouse.move(bx.x + 40, bx.y + 8);
  await page.mouse.down();
  await page.mouse.move(bx.x + 10, bx.y + 30, { steps: 3 });
  await page.mouse.move(x, y, { steps: 15 });
  await page.mouse.up();
  await sleep(1000);
}

/** Canvas nodes as seen in the DOM: id, React Flow type, screen box. */
export const canvasNodes = (page) => page.evaluate(() => [...document.querySelectorAll('.react-flow__node')].map((n) => {
  const r = n.getBoundingClientRect();
  return { id: n.dataset.id || n.getAttribute('data-id'), type: (n.className.match(/react-flow__node-(\w+)/) || [])[1], x: r.x, y: r.y, w: r.width, h: r.height, cx: r.x + r.width / 2, cy: r.y + r.height / 2 };
}));

export const zoomOut = async (page, n = 2) => { for (let i = 0; i < n; i++) { await page.click('.react-flow__controls-zoomout'); await sleep(300); } await sleep(500); };

/** Mouse drag in small steps (React Flow needs intermediate moves). */
export async function drag(page, from, to, steps = 12) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + 4, from.y + 4, { steps: 2 });
  await page.mouse.move(to.x, to.y, { steps });
  await page.mouse.up();
  await sleep(900);
}

/** Save the currently open workflow through the editor's normal keyboard command. */
export async function saveWorkflow(page) {
  const pane = await page.$('.react-flow__pane');
  const bounds = await pane?.boundingBox();
  if (bounds) await page.mouse.click(bounds.x + 12, bounds.y + 12);
  await page.keyboard.down('Control');
  await page.keyboard.press('KeyS');
  await page.keyboard.up('Control');
  await sleep(2000);
}

/** The editor saves `{nodeToOutputsMap, workflow}`; older files and fixtures are the bare workflow. */
export function unwrapCwf(doc) {
  return doc && typeof doc === 'object' && !doc.nodes && doc.workflow && typeof doc.workflow === 'object' ? doc.workflow : doc;
}

/** Read a saved .cwf as a bare workflow, waiting up to 8s for `pred` to hold. */
export async function readCwf(file, pred = () => true) {
  let last;
  for (let i = 0; i < 40; i++) {
    try { last = unwrapCwf(JSON.parse(fs.readFileSync(file, 'utf8'))); if (pred(last)) return last; } catch { /* partial write */ }
    await sleep(200);
  }
  return last;
}

/** Drag from a source handle to a target handle (by node id + data-handleid); returns false when a handle is not on screen. */
export async function connect(page, src, srcHandle, dst, dstHandle) {
  const pos = (id, kind, hid) => page.evaluate(([id, kind, hid]) => {
    const h = document.querySelector(`.react-flow__node[data-id="${id}"] .react-flow__handle.${kind}[data-handleid="${hid}"]`);
    if (!h) return null; const r = h.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  }, [id, kind, hid]);
  const a = await pos(src, 'source', srcHandle); const b = await pos(dst, 'target', dstHandle);
  if (!a || !b) return false;
  await drag(page, a, b, 20);
  return true;
}

/** Real double click: `count: 2` makes puppeteer send both press/release pairs with clickCount 1 then 2. */
export async function dblclick(page, x, y) {
  await page.mouse.click(x, y, { count: 2 });
  await sleep(1500);
}

/** Open another file of the already-open workspace (Ctrl+P) and wait for its canvas. */
export async function openFile(page, file) {
  await page.keyboard.down('Control'); await page.keyboard.press('KeyP'); await page.keyboard.up('Control');
  await sleep(800);
  await page.keyboard.type(file);
  await sleep(1200);
  await page.keyboard.press('Enter');
  await sleep(3500);
  await page.waitForSelector('.react-flow', { timeout: 30000 });
  await sleep(1500);
}

// ------------------------------------------------------------------------------------------------ Workflow Runs tree

/** Caption of the Workflow Runs tree group that holds runs without a schedule, which includes the runs of deleted schedules. */
export const MANUAL_GROUP_LABEL = '(manual / deleted schedules)';

/** Poll `fn` until it returns something truthy or `timeoutMs` has passed; returns the last value either way. */
export async function waitFor(fn, timeoutMs, stepMs = 300) {
  const end = Date.now() + timeoutMs;
  for (;;) { const v = await fn(); if (v || Date.now() > end) return v; await sleep(stepMs); }
}

/** The captions of the tree rows that are on screen, in DOM order. */
export const visibleRows = (page) => page.evaluate(() => [...document.querySelectorAll('.theia-TreeNode')].filter((e) => e.getBoundingClientRect().width > 0).map((e) => e.innerText.replace(/\s+/g, ' ').trim()));

/** Click (or double-click) the tree row with exactly this caption. A click on an expandable row expands it. */
export async function clickRow(page, caption, { double = false } = {}) {
  await page.waitForFunction((t) => [...document.querySelectorAll('.theia-TreeNode')].some((e) => e.getBoundingClientRect().width > 0 && e.innerText.replace(/\s+/g, ' ').trim() === t), { timeout: 30000 }, caption);
  const h = await page.evaluateHandle((t) => [...document.querySelectorAll('.theia-TreeNode')].find((e) => e.getBoundingClientRect().width > 0 && e.innerText.replace(/\s+/g, ' ').trim() === t), caption);
  // A stack that has run many suites lists more folders than fit on screen: scroll the row into view, or the click lands outside the panel.
  await h.asElement().evaluate((e) => e.scrollIntoView({ block: 'center' }));
  await sleep(300);
  const bx = await h.asElement().boundingBox();
  await page.mouse.click(bx.x + 60, bx.y + bx.height / 2, double ? { count: 2 } : {});
  await sleep(1500);
}

/** Run rows are labelled with a locale date and time, e.g. "1 Dec 2026, 22:08:00" or "Dec 1, 2026, 10:08:00 PM". */
export const RUN_ROW = /\d{1,2}:\d{2}:\d{2}/;

/**
 * A fresh browser profile opens the workbench's default workspace with Theia's workspace-trust dialog, a modal that swallows every
 * click until it is answered. Click "Yes, I trust the authors" when it shows up (it appears a moment after the shell); nothing
 * happens when there is no dialog.
 */
export async function trustWorkspace(page) {
  const answered = await waitFor(() => page.evaluate(() => {
    const button = [...document.querySelectorAll('button')].find((x) => x.innerText.includes('Yes, I trust'));
    button?.click();
    return !!button;
  }), 8000, 500);
  if (answered) await sleep(1500);
}

/** Open the Workflow Runs side panel once the shell is up (Theia needs a while after networkidle). */
export async function showRunsPanel(page) {
  await page.waitForFunction(() => [...document.querySelectorAll('.lm-TabBar-tab')].some((e) => e.querySelector('.lm-TabBar-tabLabel')?.innerText.trim() === 'Workflow Runs' && e.getBoundingClientRect().width > 0), { timeout: 90000 });
  await trustWorkspace(page);
  await sleep(1500);
  await openSideTab(page, 'Node Explorer'); await sleep(1500);
  await openSideTab(page, 'Workflow Runs'); await sleep(2500);
}

/** Click the first collapsed tree row with exactly this caption (expands it). Returns false when there is none. */
export async function expandCollapsedRow(page, caption) {
  const at = await page.evaluate((t) => {
    const row = [...document.querySelectorAll('.theia-TreeNode')].find((e) => e.getBoundingClientRect().width > 0
      && e.querySelector('.theia-ExpansionToggle.theia-mod-collapsed') && e.innerText.replace(/\s+/g, ' ').trim() === t);
    const r = row?.getBoundingClientRect();
    return r ? { x: r.x + 60, y: r.y + r.height / 2 } : null;
  }, caption);
  if (!at) return false;
  await page.mouse.click(at.x, at.y);
  await sleep(1500);
  return true;
}

/** Scroll the tree that holds the visible tree rows to its end; returns false when it was already there (or nothing scrolls). */
export async function scrollTreeToEnd(page) {
  const moved = await page.evaluate(() => {
    let e = [...document.querySelectorAll('.theia-TreeNode')].find((n) => n.getBoundingClientRect().width > 0); // the Runs tree: other panels hold hidden trees
    while (e && !(e.scrollHeight > e.clientHeight + 2 && /auto|scroll/.test(getComputedStyle(e).overflowY))) e = e.parentElement;
    if (!e || e.scrollTop + e.clientHeight >= e.scrollHeight - 2) return false;
    e.scrollTop = e.scrollHeight;
    return true;
  });
  if (moved) await sleep(800);
  return moved;
}

/**
 * Expand the folder of /systest/<runId>/ in the Workflow Runs tree. The tree merges a folder chain with one child into one
 * row ("systest/<runId>") but shows "systest" alone once other runs share it. The workflow list is paged (50 workflows by
 * default) and a stack that has run many suites holds more than that, so the folder may be on a later page: while it is not on
 * screen, collapsed "systest" rows are expanded and the top-level "Load more..." is clicked. Each page's folder tree is merged
 * separately, so a folder can show up twice (see the Workflow Runs tree): every collapsed "systest" row is tried.
 */
export async function expandRunFolder(page, runId) {
  const chain = `systest/${runId}`;
  for (let attempt = 0; attempt < 60; attempt++) {
    const rows = await waitFor(async () => { const r = await visibleRows(page); return r.length && r; }, 30000) || [];
    if (rows.includes(chain)) { await clickRow(page, chain); return; }
    if (rows.includes(runId)) { await clickRow(page, runId); return; }
    if (await expandCollapsedRow(page, 'systest')) continue;
    if (rows.includes('Load more...')) { await clickRow(page, 'Load more...'); continue; }
    // The tree only renders the rows in (and near) view: with many pages loaded the "Load more..." row at the bottom is not in the DOM
    // until the tree is scrolled down to it.
    if (await scrollTreeToEnd(page)) continue;
    throw new Error(`Workflow Runs tree has no row for ${chain}: ${JSON.stringify(rows)}`);
  }
  throw new Error(`Workflow Runs tree: gave up looking for ${chain}`);
}
