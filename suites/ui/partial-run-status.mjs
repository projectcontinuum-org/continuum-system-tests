// Browser scenarios: the run viewer for a partial run. A node the partial run left out has the status NOT_REQUESTED: since the "plain look" rule
// (ExecutionStatusPresentation.displayedNodeStatus) the viewer shows it exactly like a configured node: no status caption, no status icon, no
// node-status--not_requested class, opacity 1, solid border. The run data keeps NOT_REQUESTED (checked in `setup`).
//
// Run (stack from `make up`, workbench built WITH the change serving; see the README, "Browser (UI) suites"):
//   WORKBENCH_URL=http://127.0.0.1:3002 PASSTHROUGH=1 SHOT_DIR=/abs/path/to/screenshots \
//     PUPPETEER_PATH=/abs/path/to/node_modules/puppeteer node suites/ui/partial-run-status.mjs
// Env: see lib.mjs. ONLY=<comma list of setup,branch,outputs,failmix,cancelmix,themes>; every scenario but `setup` needs `setup` in the list (it
// starts the runs they open); an unknown name exits 1. About 4 minutes.
//
// The workbench has no button for a partial run, so `setup` starts them over REST (POST /api/v1/workflow/partial) as the tenant
// `systest-<runId>-ui`, and the scenarios open them from the Workflow Runs tree like a user would. The test browser sends the same tenant with
// every request the workbench makes to /api-server/ (an init script wraps XMLHttpRequest and fetch; page.setExtraHTTPHeaders would also reach the
// cross-origin font requests and fail them in the CORS preflight), so the tree lists only this suite's runs. Workflow runs cannot be deleted: they
// stay in that tenant under /systest/<runId>/. The one thing a scenario changes for everybody is Theia's colour theme (the workbench keeps it for all
// browsers): `themes` goes through all six themes and puts `Continuum (Dark)` back in a finally.
//
// Runs (workflows /systest/<runId>/<name>.cwf):
//   seed       full run of the `branch` graph; its outputs are the cache of the partial run
//   branch     target `tgt` with the outputs of src, mid and side cached: src and mid are reused, tgt runs; after (downstream of the target),
//              side and sideS (unrelated, `side` has a cached output), a Loop the target does not need and its two members are NOT_REQUESTED
//   failmix    target `join` inside a Loop with no external ancestors: okSrc SUCCESS, bad FAILED, join SKIPPED; after, other and otherS NOT_REQUESTED
//   cancelmix  target `slowS` inside a Loop with no external ancestors, cancelled while slow runs: slow ends CANCELLED, slowS never started (no
//              status), unrel and unrelS NOT_REQUESTED
//
// Scenarios:
//   branch     label / body class / colours / dim / no icon / no tooltip of every NOT_REQUESTED node and of the Loop box, SUCCESS controls, the
//              run-level icon and the Runs-tree row of the run, the edge classes against the run record
//   outputs    double-click: a NOT_REQUESTED node with a cached output, one without, a reused node (shows SUCCESS), the executed target; the
//              Node Outputs dialog is recorded as it is (rows, or the "Output not available" message, with the request statuses)
//   failmix    the same checks in a failed run, FAILED / SUCCESS / SKIPPED nodes as controls (icon, opacity, colours, tooltip), the failed run's icons
//   cancelmix  the same in a cancelled run, a CANCELLED node as control; a node that never started (no status) has the width of a NOT_REQUESTED
//              node of the same type
//   themes     all six Theia themes: the NOT_REQUESTED checks again, and the caption contrast of SUCCESS / FAILED / SKIPPED / NOT_REQUESTED captions
//              (reported, never failed): computed from the styles, with the node's own opacity and background, and measured from a screenshot
//
// Lines starting with NOTE are observations, not checks (sizes, edge classes, dialog texts, contrast ratios, how the Loop box is drawn, every
// browser error the pages saw). They are also written to <SHOT_DIR>/partial-run-status.json. The loop box is a note, not a check: it is currently
// drawn at full opacity.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  launch, record, shot, runScenarios, finishSuite, setTheme, showRunsPanel, expandRunFolder, clickRow, visibleRows,
  waitFor, sleep, RUN_ROW, MANUAL_GROUP_LABEL, WORKBENCH_URL, API, SHOT_DIR,
} from './lib.mjs';
import { nodeTemplates, workflowNode, loopNode, edge, workflowOf, nodeState, LOOP_NODE_MODEL } from '../../lib/loopmodel.js';
import { isTerminal, newRunId, flattenTree } from '../../lib/util.js';

const SUITE = 'partial-run-status';
const runId = newRunId();
const TENANT = `systest-${runId}-ui`;
const LABEL = 'Not requested';
const OTHER_LABELS = /Skipped|Success|Failed|Cancelled/;
const JOIN_MODEL = 'org.projectcontinuum.feature.base.analytics.node.JoinOnMultipleKeysNodeModel';
const ROWS = '[{"id":1,"value":10},{"id":2,"value":20},{"id":3,"value":30},{"id":4,"value":40}]';
// 6 million rows: far longer than the cancel below takes to arrive (the same recipe as canvas-theia-theme.mjs).
const SLOW = '[<#list 1..6000000 as i>{"id":${i},"value":${i % 100}}<#if i?has_next>,</#if></#list>]';
/** The icons of a node's status badge (the node's own icon and the settings icon are not in this list). */
const STATUS_ICONS = new Set(['CheckCircleIcon', 'CancelIcon', 'SkipNextIcon', 'BlockIcon', 'ScheduleIcon', 'WarningAmberIcon', 'BoltIcon']);
const THEMES = ['Continuum (Dark)', 'Continuum (Light)', 'Dark (Theia)', 'Light (Theia)', 'High Contrast (Theia)', 'High Contrast Light (Theia)'];
const T = nodeTemplates(JSON.parse(fs.readFileSync(new URL('../../fixtures/workflows/anomaly-detector.json', import.meta.url), 'utf8')));

const OBS = {};
/** An observation: printed as a NOTE line and written to the JSON file at the end; never a pass or fail. */
function observe(key, value) {
  OBS[key] = value;
  console.log(`NOTE  ${key}  -- ${typeof value === 'string' ? value : JSON.stringify(value)}`);
}
/** Everything the browser logged as an error or got as an HTTP 4xx/5xx, also what the scenario allows (the check for the unexpected ones is automatic). */
function observeErrors(scope, errs) {
  const counts = new Map();
  for (const e of errs) counts.set(e, (counts.get(e) || 0) + 1);
  observe(`${scope}: browser console errors, page errors and HTTP 4xx/5xx seen (also the allowed ones)`, [...counts].map(([e, n]) => `${n}x ${e}`));
}

// ---------------------------------------------------------------------------------------------------- platform (REST)
async function api(method, p, body) {
  const r = await fetch(API + p, {
    method,
    headers: { 'content-type': 'application/json', accept: '*/*', 'x-continuum-user-id': TENANT },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let json;
  try { json = JSON.parse(text); } catch { json = undefined; }
  return { status: r.status, json, text };
}

async function waitRun(id, done, timeoutMs = 120000) {
  const t0 = Date.now();
  for (;;) {
    const rec = (await api('GET', `/api/v1/workflow-runs/${encodeURIComponent(id)}`)).json;
    if (rec && done(rec)) return rec;
    if (Date.now() - t0 > timeoutMs) return rec;
    await sleep(500);
  }
}
const endedRun = (rec) => isTerminal(rec.status);

async function registered(query, id) {
  const r = await api('GET', `/api/v1/node-explorer/search?query=${encodeURIComponent(query)}`);
  const item = flattenTree(r.json).find((i) => i.id === id);
  if (!item || !item.nodeInfo) throw new Error(`the node explorer has no ${id} for "${query}" (HTTP ${r.status})`);
  return item.nodeInfo;
}

const workflow = (label, nodes, edges) => ({ ...workflowOf({ runId, tenant: 'ui', label, nodes, edges }), name: `/systest/${runId}/${label}.cwf` });

async function startPartial(wf, targetNodeId, nodeToOutputsMap) {
  const r = await api('POST', '/api/v1/workflow/partial', { workflow: wf, targetNodeId, nodeToOutputsMap });
  if (r.status < 200 || r.status > 299 || !r.json || !r.json.workflowId) throw new Error(`POST /workflow/partial answered ${r.status}: ${r.text.slice(0, 200)}`);
  return r.json.workflowId;
}

/** `id -> status` of the nodes that differ from `want` ('' for a node without status). */
function statusMismatches(rec, want) {
  const bad = [];
  for (const [id, status] of Object.entries(want)) {
    const got = nodeState(rec, id).status ?? '';
    if (got !== status) bad.push(`${id}: ${got || 'no status'} (want ${status || 'no status'})`);
  }
  return bad;
}

/** The run record once the run ended and every node in `want` has its status: a node's last status can reach the record a moment after the run's. */
const settled = (id, want, timeoutMs = 60000) => waitRun(id, (r) => endedRun(r) && statusMismatches(r, want).length === 0, timeoutMs);

const S = {}; // filled by `setup`: ids and records of the runs

async function setup() {
  const loopInfo = await registered('Loop', LOOP_NODE_MODEL);
  const joinInfo = await registered('Join on Multiple Keys', JOIN_MODEL);

  // branch: src -> mid -> tgt -> after, src -> side -> sideS, and a Loop (never needed) with two members fed by src.
  const branchNodes = [
    workflowNode({ id: 'src', template: T.CreateTableNodeModel, properties: { jsonArrayString: ROWS }, x: 40, y: 40 }),
    workflowNode({ id: 'mid', template: T.AnomalyDetectorZScoreNodeModel, x: 380, y: 40 }),
    workflowNode({ id: 'tgt', template: T.ConditionalSplitterNodeModel, x: 720, y: 40 }),
    workflowNode({ id: 'after', template: T.AnomalyDetectorZScoreNodeModel, x: 1060, y: 40 }),
    workflowNode({ id: 'side', template: T.AnomalyDetectorZScoreNodeModel, x: 380, y: 260 }),
    workflowNode({ id: 'sideS', template: T.ConditionalSplitterNodeModel, x: 720, y: 260 }),
    // condition `false`: with the default one the full run of this graph fails.
    loopNode({ id: 'L', registered: loopInfo, properties: { condition: 'false' }, x: 380, y: 480, width: 760, height: 240 }),
    workflowNode({ id: 'lscore', template: T.AnomalyDetectorZScoreNodeModel, parent: 'L', x: 40, y: 80 }),
    workflowNode({ id: 'lsplit', template: T.ConditionalSplitterNodeModel, parent: 'L', x: 380, y: 80 }),
  ];
  const branchEdges = [
    edge('src', 'data', 'mid', 'data'), edge('mid', 'data', 'tgt', 'data'), edge('tgt', 'high', 'after', 'data'),
    edge('src', 'data', 'side', 'data'), edge('side', 'data', 'sideS', 'data'),
    edge('src', 'data', 'lscore', 'data'), edge('lscore', 'data', 'lsplit', 'data'),
  ];
  const full = await api('POST', '/api/v1/workflow', workflow('seed', branchNodes, branchEdges));
  if (full.status < 200 || full.status > 299 || !full.json || !full.json.workflowId) throw new Error(`POST /workflow answered ${full.status}: ${full.text.slice(0, 200)}`);
  S.seedId = full.json.workflowId;
  const seed = await waitRun(S.seedId, (r) => endedRun(r) && Object.keys((r.data && r.data.nodeToOutputMap) || {}).length > 0);
  const outputs = (seed && seed.data && seed.data.nodeToOutputMap) || {};
  const cache = {};
  for (const id of ['src', 'mid', 'side']) if (outputs[id]) cache[id] = JSON.parse(JSON.stringify(outputs[id]));
  record('Setup', 'the full run of the branch graph ended and stored outputs for src, mid and side (the partial run reuses them)',
    !!seed && endedRun(seed) && Object.keys(cache).length === 3, `${S.seedId} ${seed && seed.status}; stored: ${Object.keys(outputs).join(',')}`);
  if (Object.keys(cache).length !== 3) throw new Error('no cached outputs to start the partial run with');

  S.branchId = await startPartial(workflow('branch', branchNodes, branchEdges), 'tgt', cache);
  const wantBranch = { src: 'SUCCESS', mid: 'SUCCESS', tgt: 'SUCCESS', after: 'NOT_REQUESTED', side: 'NOT_REQUESTED', sideS: 'NOT_REQUESTED', L: 'NOT_REQUESTED', lscore: 'NOT_REQUESTED', lsplit: 'NOT_REQUESTED' };
  S.branch = await settled(S.branchId, wantBranch);
  const badBranch = statusMismatches(S.branch, wantBranch);
  record('Setup', 'branch run: FINISHED; src, mid (reused) and tgt (target) SUCCESS; after, side, sideS, L, lscore, lsplit NOT_REQUESTED',
    S.branch && S.branch.status === 'FINISHED' && !badBranch.length, `${S.branchId} ${S.branch && S.branch.status} ${badBranch.join(' | ')}`);

  // failmix: the target join is inside a Loop with no external ancestors, so strict partial validation permits an empty cache.
  // okSrc succeeds, bad fails, join is skipped; after and the other branch are unrelated.
  const failNodes = [
    loopNode({ id: 'failLoop', registered: loopInfo, properties: { condition: 'false' }, x: 380, y: 80, width: 760, height: 360 }),
    workflowNode({ id: 'okSrc', template: T.CreateTableNodeModel, properties: { jsonArrayString: ROWS }, parent: 'failLoop', x: 40, y: 40 }),
    workflowNode({ id: 'bad', template: T.CreateTableNodeModel, properties: { jsonArrayString: 'this is not json' }, parent: 'failLoop', x: 40, y: 220 }),
    workflowNode({ id: 'join', template: joinInfo, parent: 'failLoop', x: 420, y: 140 }),
    workflowNode({ id: 'after', template: T.ConditionalSplitterNodeModel, x: 1200, y: 140 }),
    workflowNode({ id: 'other', template: T.CreateTableNodeModel, properties: { jsonArrayString: ROWS }, x: 40, y: 480 }),
    workflowNode({ id: 'otherS', template: T.ConditionalSplitterNodeModel, x: 420, y: 480 }),
  ];
  const failEdges = [edge('okSrc', 'data', 'join', 'left'), edge('bad', 'data', 'join', 'right'), edge('other', 'data', 'otherS', 'data')];
  S.failmixId = await startPartial(workflow('failmix', failNodes, failEdges), 'join', {});
  const wantFail = { okSrc: 'SUCCESS', bad: 'FAILED', join: 'SKIPPED', after: 'NOT_REQUESTED', other: 'NOT_REQUESTED', otherS: 'NOT_REQUESTED' };
  S.failmix = await settled(S.failmixId, wantFail);
  const badFail = statusMismatches(S.failmix, wantFail);
  record('Setup', 'failmix run: FAILED; okSrc SUCCESS, bad FAILED, join SKIPPED; after, other, otherS NOT_REQUESTED',
    S.failmix && S.failmix.status === 'FAILED' && !badFail.length, `${S.failmixId} ${S.failmix && S.failmix.status} ${badFail.join(' | ')}`);

  // cancelmix: the target slowS is inside a Loop with no external ancestors; cancel while the slow node runs.
  const cancelNodes = [
    loopNode({ id: 'cancelLoop', registered: loopInfo, properties: { condition: 'false' }, x: 380, y: 80, width: 760, height: 360 }),
    workflowNode({ id: 'slow', template: T.CreateTableNodeModel, properties: { jsonArrayString: SLOW }, parent: 'cancelLoop', x: 40, y: 40 }),
    workflowNode({ id: 'slowS', template: T.ConditionalSplitterNodeModel, parent: 'cancelLoop', x: 420, y: 140 }),
    workflowNode({ id: 'unrel', template: T.CreateTableNodeModel, properties: { jsonArrayString: ROWS }, x: 40, y: 260 }),
    workflowNode({ id: 'unrelS', template: T.ConditionalSplitterNodeModel, x: 380, y: 260 }),
  ];
  const cancelEdges = [edge('slow', 'data', 'slowS', 'data'), edge('unrel', 'data', 'unrelS', 'data')];
  S.cancelmixId = await startPartial(workflow('cancelmix', cancelNodes, cancelEdges), 'slowS', {});
  try {
    await waitRun(S.cancelmixId, (r) => nodeState(r, 'slow').status === 'BUSY' || endedRun(r), 60000);
  } finally {
    await api('POST', `/api/v1/workflow/${encodeURIComponent(S.cancelmixId)}/cancel`); // a run that already ended refuses; that is fine
  }
  S.cancelmix = await settled(S.cancelmixId, { slow: 'CANCELLED', slowS: '', unrel: 'NOT_REQUESTED', unrelS: 'NOT_REQUESTED' }, 90000);
  const badCancel = statusMismatches(S.cancelmix, { slow: 'CANCELLED', slowS: '', unrel: 'NOT_REQUESTED', unrelS: 'NOT_REQUESTED' });
  record('Setup', 'cancelmix run: CANCELLED; slow CANCELLED; slowS never started (no status); unrel and unrelS NOT_REQUESTED',
    S.cancelmix && S.cancelmix.status === 'CANCELLED' && !badCancel.length, `${S.cancelmixId} ${S.cancelmix && S.cancelmix.status} ${badCancel.join(' | ')}`);
  observe('Setup runs', { tenant: TENANT, seed: S.seedId, branch: S.branchId, failmix: S.failmixId, cancelmix: S.cancelmixId });
}

// ---------------------------------------------------------------------------------------------------- browser
/** Every request the workbench makes to /api-server/ carries this suite's tenant (see the header comment). */
async function actAs(page) {
  await page.evaluateOnNewDocument((uid) => {
    const needs = (u) => { try { const x = new URL(String(u), location.href); return x.origin === location.origin && x.pathname.startsWith('/api-server/'); } catch { return false; } };
    const open = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (m, u, ...rest) { this.__tenant = needs(u); return open.call(this, m, u, ...rest); };
    const send = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.send = function (...args) { if (this.__tenant) this.setRequestHeader('x-continuum-user-id', uid); return send.apply(this, args); };
    const doFetch = window.fetch;
    window.fetch = function (input, init) {
      const url = typeof input === 'string' || input instanceof URL ? input : input.url;
      if (needs(url)) {
        const h = new Headers((init && init.headers) || (input instanceof Request ? input.headers : undefined));
        h.set('x-continuum-user-id', uid);
        return input instanceof Request ? doFetch.call(this, new Request(input, { headers: h })) : doFetch.call(this, input, { ...init, headers: h });
      }
      return doFetch.call(this, input, init);
    };
  }, TENANT);
}

const rowIconOf = (page, caption) => page.evaluate((t) => {
  const row = [...document.querySelectorAll('.theia-TreeNode')].find((e) => e.getBoundingClientRect().width > 0 && e.innerText.replace(/\s+/g, ' ').trim() === t);
  return row ? [...row.querySelectorAll('.theia-tree-icon')].map((i) => i.className).join(' ') : null;
}, caption);

/** Load the workbench, open the only run of `workflowLabel` from the Workflow Runs tree, wait for the viewer to show it. Returns the run row's icon classes. */
async function openRun(page, workflowLabel) {
  await actAs(page);
  await page.goto(WORKBENCH_URL + '/', { waitUntil: 'networkidle2', timeout: 120000 });
  await showRunsPanel(page);
  await expandRunFolder(page, runId);
  await clickRow(page, workflowLabel);
  await clickRow(page, MANUAL_GROUP_LABEL);
  const run = await waitFor(async () => (await visibleRows(page)).find((t) => RUN_ROW.test(t)), 20000);
  if (!run) throw new Error(`no run row under ${workflowLabel}: ${JSON.stringify(await visibleRows(page))}`);
  const rowIcon = await rowIconOf(page, run);
  await clickRow(page, run, { double: true });
  const ready = await waitFor(() => page.evaluate(() => {
    const rf = [...document.querySelectorAll('.react-flow')].filter((e) => e.getBoundingClientRect().width > 0).pop();
    return !!rf && !!rf.querySelector('.react-flow__panel.top.right svg[data-testid]')
      && [...rf.querySelectorAll('.react-flow__node')].some((n) => /Success|Failed|Cancelled|Skipped/.test(n.innerText));
  }), 60000, 500);
  if (!ready) { await shot(page, `${workflowLabel}-viewer-not-ready`); throw new Error(`the viewer never showed run ${workflowLabel}`); }
  await sleep(2500); // the canvas fits itself to the nodes
  return { run, rowIcon };
}

/** One consistent look at the viewer's canvas: palette colours, the given nodes, all edges and the run-level icon. */
function snapshot(page, ids) {
  return page.evaluate((ids) => {
    const rf = [...document.querySelectorAll('.react-flow')].filter((e) => e.getBoundingClientRect().width > 0).pop();
    if (!rf) return null;
    const probe = document.createElement('i');
    document.body.appendChild(probe);
    const norm = (c) => { // any CSS colour as the browser's computed string
      if (!c || !String(c).trim()) return '';
      probe.style.color = '';
      probe.style.color = String(c).trim();
      return probe.style.color ? getComputedStyle(probe).color : `INVALID(${c})`;
    };
    const root = getComputedStyle(document.documentElement);
    const palette = {};
    for (const k of ['text-disabled', 'text-primary', 'error-main', 'success-main', 'info-main']) palette[k] = norm(root.getPropertyValue('--mui-palette-' + k));
    const opaque = (s) => /^rgb\(/.test(s) || (/^color\(/.test(s) && !s.includes('/'));
    const box = (e) => { const b = e.getBoundingClientRect(); return { x: b.x, y: b.y, w: b.width, h: b.height }; };
    const nodes = {};
    for (const id of ids) {
      const n = rf.querySelector(`.react-flow__node[data-id="${id}"]`);
      if (!n) { nodes[id] = null; continue; }
      const cs = getComputedStyle(n);
      const body = n.querySelector('[class*="node-status--"]');
      const loop = n.classList.contains('loop-node-wrapper');
      const statusCaption = [...n.querySelectorAll('.MuiTypography-caption')].find((c) => !/^#/.test(c.innerText.trim()) && !/^\d/.test(c.innerText.trim()));
      const badge = loop ? n.querySelector('.loop-node-status') : n.querySelector('.status-badge');
      const behind = []; // background layers behind the node, nearest first, up to the first opaque one
      for (let e = n.parentElement; e; e = e.parentElement) {
        const bg = norm(getComputedStyle(e).backgroundColor);
        if (bg && bg !== 'rgba(0, 0, 0, 0)') behind.push(bg);
        if (opaque(bg)) break;
      }
      nodes[id] = {
        loop,
        status: ((/node-status--([a-z_]+)/.exec(body ? body.className.toString() : '')) || [])[1] ?? null,
        directBody: !!body && body.parentElement === n,
        text: n.innerText.replace(/\s+/g, ' ').trim(),
        opacity: cs.opacity,
        borderStyle: cs.borderTopStyle,
        borderWidth: cs.borderTopWidth,
        borderColor: norm(cs.borderTopColor),
        background: cs.backgroundColor,
        backdrop: cs.backdropFilter,
        caption: statusCaption ? { text: statusCaption.innerText.trim(), color: norm(getComputedStyle(statusCaption).color), box: box(statusCaption) } : null,
        badgeSvgs: badge ? [...badge.querySelectorAll('svg')].map((s) => s.getAttribute('data-testid') || 'svg') : null,
        icons: [...n.querySelectorAll('svg[data-testid]')].map((s) => s.getAttribute('data-testid')),
        spinner: !!n.querySelector('.MuiCircularProgress-root'),
        mirage: !!n.querySelector('l-mirage'),
        width: n.offsetWidth,
        height: n.offsetHeight,
        box: box(n),
        behind,
      };
    }
    const edges = [...rf.querySelectorAll('.react-flow__edge')].map((e) => {
      const p = e.querySelector('path.react-flow__edge-path');
      return {
        id: (e.getAttribute('data-testid') || '').replace(/^rf__edge-/, ''),
        classes: p ? [...p.classList].filter((c) => c.startsWith('continuum-edge')) : [],
        loopScoped: e.classList.contains('loop-scoped-edge'),
        breakMark: !!e.querySelector('.continuum-edge__break-mark'),
      };
    });
    const panel = [...rf.querySelectorAll('.react-flow__panel.top.right svg[data-testid]')].map((s) => s.getAttribute('data-testid'));
    probe.remove();
    return { palette, nodes, edges, panel, bodyClass: document.body.className };
  }, ids);
}

/** Centre and size (viewport px) of a part of a node: its status caption, its "#id" caption, its status badge or the badge's icon; `node`: a point inside the node's padding. */
const partOf = (page, id, which) => page.evaluate((id, which) => {
  const rf = [...document.querySelectorAll('.react-flow')].filter((e) => e.getBoundingClientRect().width > 0).pop();
  const n = rf && rf.querySelector(`.react-flow__node[data-id="${id}"]`);
  if (!n) return null;
  if (which === 'node') { const b = n.getBoundingClientRect(); return { x: b.x + 8, y: b.y + 8, w: b.width, h: b.height }; }
  const captions = [...n.querySelectorAll('.MuiTypography-caption')];
  let el = null;
  if (which === 'caption') el = captions.find((c) => !/^#/.test(c.innerText.trim()) && !/^\d/.test(c.innerText.trim()));
  else if (which === 'id') el = captions.find((c) => c.innerText.trim() === '#' + id) ?? n.querySelector('.node-header-id'); // the id sits in the node's header strip
  else if (which === 'badge') el = n.querySelector('.status-badge, .loop-node-status');
  else if (which === 'icon') el = n.querySelector('.status-badge svg');
  if (!el) return null;
  const b = el.getBoundingClientRect();
  return { x: b.x + b.width / 2, y: b.y + b.height / 2, w: b.width, h: b.height };
}, id, which);

const parkMouse = async (page) => { await page.mouse.move(3, 3); await sleep(600); };
async function hoverTips(page, at) {
  await page.mouse.move(at.x, at.y);
  await sleep(1300);
  return page.evaluate(() => [...document.querySelectorAll('[role="tooltip"]')].map((t) => t.innerText.replace(/\s+/g, ' ').trim()).filter(Boolean));
}

/** A clip around the union of `boxes` (viewport px) written to <SHOT_DIR>/<name>.png. */
async function clipShot(page, name, boxes, { pad = 8, scale = 2 } = {}) {
  const x0 = Math.min(...boxes.map((b) => b.x)); const y0 = Math.min(...boxes.map((b) => b.y));
  const x1 = Math.max(...boxes.map((b) => b.x + b.w)); const y1 = Math.max(...boxes.map((b) => b.y + b.h));
  const clip = { x: Math.max(0, x0 - pad), y: Math.max(0, y0 - pad), width: x1 - x0 + 2 * pad, height: y1 - y0 + 2 * pad, scale };
  await page.screenshot({ path: path.join(SHOT_DIR, `${name}.png`), clip });
}

// ---------------------------------------------------------------------------------------------------- checks
/** What is wrong with the given nodes as NOT_REQUESTED nodes, by concern. `loop`: a Loop box (its dimming is a note, see the header). */
function notRequestedProblems(snap, ids, { loop = false } = {}) {
  const p = { label: [], cls: [], colour: [], dim: [], icon: [] };
  const disabled = snap.palette['text-disabled'];
  for (const id of ids) {
    const m = snap.nodes[id];
    if (!m) { for (const k of Object.keys(p)) p[k].push(`${id}: not on the canvas`); continue; }
    // Plain look since round 13 (ExecutionStatusPresentation.displayedNodeStatus): NOT_REQUESTED shows no status at all, like a configured node.
    if (m.caption || m.text.includes(LABEL) || OTHER_LABELS.test(m.text)) p.label.push(`${id}: caption "${m.caption?.text}", node text "${m.text}"`);
    if (m.status !== null && m.status !== 'configured') p.cls.push(`${id}: status class ${m.status} (want none or configured)`);
    if (m.status === 'not_requested') p.colour.push(`${id}: still carries node-status--not_requested`);
    if (!loop && (m.opacity !== '1' || m.borderStyle !== 'solid')) p.dim.push(`${id}: opacity ${m.opacity}, border ${m.borderStyle}`);
    if (loop && m.opacity !== '1') p.dim.push(`${id}: opacity ${m.opacity}`);
    const shown = (m.icons || []).filter((i) => STATUS_ICONS.has(i));
    if ((m.badgeSvgs && m.badgeSvgs.length) || shown.length || m.spinner || m.mirage) p.icon.push(`${id}: badge ${JSON.stringify(m.badgeSvgs)}, status icons ${JSON.stringify(shown)}, spinner ${m.spinner}, pre/post ${m.mirage}`);
  }
  return p;
}

function checkNotRequested(scope, snap, ids) {
  const p = notRequestedProblems(snap, ids);
  const names = ids.join(', ');
  const sample = snap.nodes[ids[0]];
  record('Label', `${scope}: ${names} show no status caption (plain configured look; none of Not requested/Skipped/Success/Failed/Cancelled)`, !p.label.length, p.label.join(' | ') || `e.g. "${sample && sample.text}"`);
  record('Class', `${scope}: ${names} carry no node-status class except the plain "configured" one`, !p.cls.length, p.cls.join(' | '));
  record('Colour', `${scope}: ${names}: never carry node-status--not_requested (no dimmed look)`, !p.colour.length, p.colour.join(' | '));
  record('Dim', `${scope}: ${names}: wrapper opacity 1 and a solid border`, !p.dim.length, p.dim.join(' | '));
  record('Icon', `${scope}: ${names} show no status icon (nothing in the badge, no status svg, no spinner)`, !p.icon.length, p.icon.join(' | '));
}

/** The Loop box: label, body class, caption colour and no icon are checks; how it is dimmed is a note. */
function checkLoopBox(scope, snap, id) {
  const p = notRequestedProblems(snap, [id], { loop: true });
  const bad = [...p.label, ...p.cls, ...p.colour, ...p.dim, ...p.icon];
  const m = snap.nodes[id];
  record('Loop', `${scope}: the Loop box ${id} shows as the plain configured loop (no status caption, no not_requested class, no status icon, opacity 1)`, !bad.length, bad.join(' | ') || `"${m && m.text}"`);
  observe(`${scope}: Loop box ${id} drawing`, { opacity: m && m.opacity, borderStyle: m && m.borderStyle, borderWidth: m && m.borderWidth, background: m && m.background, width: m && m.width,
    dimmedLikeOtherNodes: !!m && m.opacity === '0.55' && m.borderStyle === 'dashed', captionColour: m && m.caption && m.caption.color });
}

/** Hover the node, its caption, its "#id" caption and its badge area for each node: no tooltip may show (a status with no badge has nothing to explain). */
async function checkNoTooltip(page, scope, ids, evidence) {
  const bad = []; const info = []; let hovered = 0;
  for (const id of ids) {
    for (const which of ['node', 'caption', 'id', 'badge']) {
      const at = await partOf(page, id, which);
      if (!at && (which === 'caption' || which === 'badge')) { info.push(`${id}/${which}: none (a plain node has no status caption or badge)`); continue; }
      if (!at) { bad.push(`${id}/${which}: no such element`); continue; }
      if (at.w < 1 || at.h < 1) { info.push(`${id}/${which} is ${Math.round(at.w)}x${Math.round(at.h)} px: nothing to hover`); continue; }
      await parkMouse(page);
      const tips = await hoverTips(page, at);
      hovered++;
      if (evidence && id === ids[0] && which === 'caption') await shot(page, evidence);
      if (tips.length) bad.push(`${id}/${which}: ${JSON.stringify(tips)}`);
    }
  }
  await parkMouse(page);
  record('Tooltip', `${scope}: hovering the node, its caption, its "#id" caption and its badge area (${ids.join(', ')}) shows no tooltip`, !bad.length && hovered >= ids.length, `${hovered} hovers; ${[...bad, ...info].join(' | ')}`);
}

const CONTROLS = {
  success: { icon: 'CheckCircleIcon', caption: 'Success', opacity: '1', style: 'solid', captionColour: 'success-main' },
  failed: { icon: 'CancelIcon', caption: 'Failed', opacity: '1', style: 'solid', captionColour: 'error-main', borderColour: 'error-main' },
  skipped: { icon: 'SkipNextIcon', caption: 'Skipped', opacity: '0.55', style: 'dashed', captionColour: 'text-disabled', borderColour: 'text-disabled' },
  cancelled: { icon: 'BlockIcon', caption: 'Cancelled', opacity: '0.55', style: 'dashed', captionColour: 'text-disabled', borderColour: 'text-disabled' },
};
function controlProblems(snap, id, want) {
  const m = snap.nodes[id];
  if (!m) return [`${id}: not on the canvas`];
  const p = [];
  if (m.caption?.text !== want.caption) p.push(`caption "${m.caption?.text}", want "${want.caption}"`);
  if ((m.badgeSvgs || []).join() !== want.icon) p.push(`badge icon ${JSON.stringify(m.badgeSvgs)}, want ${want.icon}`);
  if (m.opacity !== want.opacity) p.push(`opacity ${m.opacity}, want ${want.opacity}`);
  if (m.borderStyle !== want.style) p.push(`border ${m.borderStyle}, want ${want.style}`);
  if (m.caption?.color !== snap.palette[want.captionColour]) p.push(`caption colour ${m.caption?.color}, want ${snap.palette[want.captionColour]} (${want.captionColour})`);
  if (want.borderColour && m.borderColor !== snap.palette[want.borderColour]) p.push(`border colour ${m.borderColor}, want ${snap.palette[want.borderColour]} (${want.borderColour})`);
  return p.map((x) => `${id}: ${x}`);
}
function checkControls(scope, snap, byStatus) {
  for (const [status, ids] of Object.entries(byStatus)) {
    const want = CONTROLS[status];
    const bad = ids.flatMap((id) => controlProblems(snap, id, want));
    record('Controls', `${scope}: ${status.toUpperCase()} node(s) ${ids.join(', ')} keep their look: ${want.icon}, caption "${want.caption}" in ${want.captionColour}, opacity ${want.opacity}, ${want.style} border`, !bad.length, bad.join(' | '));
  }
}

/** The run-level icon in the viewer's toolbar and the icon of the run's row in the Runs tree must not depend on NOT_REQUESTED nodes. */
function checkRunIcons(scope, snap, rowIcon, want) {
  record('Run', `${scope}: the run-level icon is ${want.panel} and the Runs-tree row icon is ${want.row}`,
    snap.panel.join() === want.panel && (rowIcon || '').split(/\s+/).includes(want.row), `toolbar ${JSON.stringify(snap.panel)}, row "${rowIcon}"`);
}

/** The viewer draws an edge as the run record says (DELIVERED / BROKEN / none); the classes next to NOT_REQUESTED nodes are recorded. */
function checkEdges(scope, snap, record_, nrIds) {
  const recorded = Object.fromEntries(((record_.data && record_.data.workflowSnapshot && record_.data.workflowSnapshot.edges) || []).map((e) => [e.id, (e.data && e.data.status) || null]));
  const classOf = { DELIVERED: 'continuum-edge--delivered', BROKEN: 'continuum-edge--broken' };
  const bad = [];
  for (const e of snap.edges) {
    const want = recorded[e.id] ? [classOf[recorded[e.id]]] : [];
    if (e.classes.join() !== want.join()) bad.push(`${e.id}: classes ${JSON.stringify(e.classes)}, record says ${recorded[e.id]}`);
    if (e.breakMark !== (recorded[e.id] === 'BROKEN')) bad.push(`${e.id}: break mark ${e.breakMark}`);
  }
  for (const id of Object.keys(recorded)) if (!snap.edges.some((e) => e.id === id)) bad.push(`${id}: not drawn`);
  record('Edges', `${scope}: every edge carries the class its recorded status asks for (DELIVERED: continuum-edge--delivered, BROKEN: --broken with a break mark, none: no class)`, !bad.length && snap.edges.length > 0, bad.join(' | ') || `${snap.edges.length} edges`);
  const nr = new Set(nrIds);
  const parts = ((record_.data && record_.data.workflowSnapshot && record_.data.workflowSnapshot.edges) || []).map((e) => {
    const into = nr.has(e.target); const out = nr.has(e.source);
    const dom = snap.edges.find((d) => d.id === e.id);
    return { id: e.id, where: into && out ? 'between not-requested nodes' : into ? 'into a not-requested node' : out ? 'out of a not-requested node' : 'other', recorded: recorded[e.id], classes: dom ? dom.classes : 'not drawn' };
  });
  observe(`${scope}: edges`, parts);
}

// ---------------------------------------------------------------------------------------------------- scenarios
const BRANCH_IDS = ['src', 'mid', 'tgt', 'after', 'side', 'sideS', 'L', 'lscore', 'lsplit'];

async function scenarioBranch() {
  const { browser, page, errs } = await launch();
  try {
    const { rowIcon } = await openRun(page, 'branch');
    const snap = await snapshot(page, BRANCH_IDS);
    await shot(page, 'branch-viewer');
    const nr = ['after', 'side', 'sideS', 'lscore', 'lsplit'];
    checkNotRequested('branch run', snap, nr);
    checkLoopBox('branch run', snap, 'L');
    checkControls('branch run', snap, { success: ['src', 'mid', 'tgt'] });
    checkRunIcons('branch run', snap, rowIcon, { panel: 'ChecklistRtlSharpIcon', row: 'codicon-pass-filled' });
    checkEdges('branch run', snap, S.branch, [...nr, 'L']);
    const size = (id) => { const m = snap.nodes[id]; return m ? `${m.width}x${m.height}` : 'missing'; };
    observe('branch run: node sizes in css px (width x height)', { mid_SUCCESS: size('mid'), after_NOT_REQUESTED: size('after'), side_NOT_REQUESTED: size('side'), tgt_SUCCESS_with_duration: size('tgt'), sideS_NOT_REQUESTED: size('sideS'), lscore_member: size('lscore') });
    const m = snap.nodes;
    await clipShot(page, 'branch-row-crop', [m.mid.box, m.tgt.box, m.after.box]);
    await clipShot(page, 'branch-side-crop', [m.side.box, m.sideS.box]);
    await clipShot(page, 'branch-loop-crop', [m.L.box]);
    await checkNoTooltip(page, 'branch run', ['after', 'lscore'], 'branch-hover-not-requested');
    const loopAt = await partOf(page, 'L', 'badge');
    if (loopAt) {
      await parkMouse(page);
      const tips = await hoverTips(page, loopAt);
      record('Tooltip', 'branch run: hovering the Loop box status shows no tooltip', tips.length === 0, JSON.stringify(tips));
      await parkMouse(page);
    }
  } finally { observeErrors('branch run', errs); await browser.close(); }
}

const DATA_PATH = /\/api-server\/api\/v1\/data\/([^/]+)\/nodes\/([^/]+)\/outputs\/([^/?]+)\?(.*)$/;
/** Every node-output request of the page: {workflowId, nodeId, outputId, status}. */
function watchDataRequests(page) {
  const seen = [];
  page.on('response', (r) => {
    const m = r.url().match(DATA_PATH);
    if (m) seen.push({ workflowId: decodeURIComponent(m[1]), nodeId: m[2], outputId: m[3], status: r.status() });
  });
  return seen;
}
const openDialog = (page) => page.evaluate(() => [...document.querySelectorAll('.MuiDialog-root')].some((d) => d.getBoundingClientRect().width > 0));
const readDialog = (page) => page.evaluate(() => {
  const d = [...document.querySelectorAll('.MuiDialog-root')].find((e) => e.getBoundingClientRect().width > 0);
  if (!d) return null;
  const grid = d.querySelector('[data-testid="node-output-table"]');
  const msg = d.querySelector('[data-testid="node-output-unavailable"]');
  const rows = grid ? [...grid.querySelectorAll('.MuiDataGrid-row')].map((r) => [...r.querySelectorAll('.MuiDataGrid-cell')].map((c) => c.innerText.trim())) : [];
  return {
    title: (d.querySelector('.MuiDialogTitle-root') || {}).innerText ?? null,
    tabs: [...d.querySelectorAll('[role="tab"]')].map((t) => t.innerText.trim()),
    port: (d.querySelector('.MuiSelect-select') || {}).innerText ?? null,
    table: !!grid,
    rows: rows.length,
    firstRow: rows[0] ?? null,
    unavailable: msg ? msg.innerText.trim() : null,
    text: d.innerText.replace(/\s+/g, ' ').trim().slice(0, 300),
  };
});

async function scenarioOutputs() {
  // The api-server answers 404 for the output of a reused node read through the partial run's id; the dialog shows that, so the browser may see it.
  const { browser, page, errs } = await launch({ allow: [/^http 404 GET \S*\/api-server\/api\/v1\/data\//] });
  const seen = watchDataRequests(page);
  try {
    await openRun(page, 'branch');
    const cases = [
      { id: 'side', what: 'a NOT_REQUESTED node that holds a cached output', opens: true },
      { id: 'after', what: 'a NOT_REQUESTED node without an output', opens: false },
      { id: 'mid', what: 'a reused node (a cached ancestor that shows SUCCESS)', opens: true },
      { id: 'tgt', what: 'the executed target', opens: true, table: true },
    ];
    for (const c of cases) {
      const snap = await snapshot(page, [c.id]);
      const b = snap.nodes[c.id].box;
      const first = seen.length;
      await page.mouse.click(b.x + b.w / 2, b.y + b.h / 2, { count: 2 });
      const opened = await waitFor(() => openDialog(page), c.opens ? 15000 : 3500, 250);
      if (!c.opens) {
        record('Outputs', `double-click on ${c.what} (${c.id}) opens no dialog`, !opened, `dialog: ${opened}`);
        observe(`outputs: ${c.id}`, { opens: !!opened });
        continue;
      }
      if (!opened) { record('Outputs', `double-click on ${c.what} (${c.id}) opens the Node Outputs dialog`, false, 'no dialog'); continue; }
      await waitFor(() => page.evaluate(() => {
        const d = [...document.querySelectorAll('.MuiDialog-root')].find((e) => e.getBoundingClientRect().width > 0);
        return !!d && (!!d.querySelector('[data-testid="node-output-unavailable"]') || d.querySelectorAll('[data-testid="node-output-table"] .MuiDataGrid-row').length > 0 || /Could not load|no readable location/.test(d.innerText));
      }), 30000, 400);
      await sleep(800);
      const d = await readDialog(page);
      await shot(page, `outputs-${c.id}`);
      const requests = seen.slice(first);
      const showsOutcome = !!d && (d.rows > 0 || !!d.unavailable);
      const ok = c.table ? !!d && d.table && d.rows > 0 && requests.some((r) => r.nodeId === c.id && r.status === 200) : showsOutcome;
      record('Outputs', `double-click on ${c.what} (${c.id}) opens the Node Outputs dialog with ${c.table ? 'the output table (HTTP 200)' : 'the output table or the "Output not available" message'}`, ok,
        `${d && (d.rows > 0 ? `${d.rows} rows, first ${JSON.stringify(d.firstRow)}` : `message "${d.unavailable}"`)}; requests ${JSON.stringify(requests)}`);
      observe(`outputs: ${c.id}`, { dialog: d, requests });
      await page.click('.MuiDialog-root button[aria-label="close"]').catch(() => page.keyboard.press('Escape'));
      await waitFor(async () => !(await openDialog(page)), 8000, 250);
      await sleep(400);
    }
  } finally { observeErrors('outputs', errs); await browser.close(); }
}

async function scenarioFailmix() {
  const { browser, page, errs } = await launch();
  try {
    const { rowIcon } = await openRun(page, 'failmix');
    const ids = ['okSrc', 'bad', 'join', 'after', 'other', 'otherS'];
    const snap = await snapshot(page, ids);
    await shot(page, 'failmix-viewer');
    checkNotRequested('failmix run', snap, ['after', 'other', 'otherS']);
    checkControls('failmix run', snap, { success: ['okSrc'], failed: ['bad'], skipped: ['join'] });
    // The NOT_REQUESTED checks must tell a SKIPPED node apart (it has the same dimming, so only label, class and icon differ).
    const asNotRequested = notRequestedProblems(snap, ['join']);
    record('Controls', 'failmix run: the NOT_REQUESTED checks reject the SKIPPED node join (its label, its class and its icon differ)', asNotRequested.label.length > 0 && asNotRequested.cls.length > 0 && asNotRequested.icon.length > 0,
      JSON.stringify({ label: asNotRequested.label.length, cls: asNotRequested.cls.length, icon: asNotRequested.icon.length, dim: asNotRequested.dim.length, colour: asNotRequested.colour.length }));
    checkRunIcons('failmix run', snap, rowIcon, { panel: 'ClearSharpIcon', row: 'codicon-error' });
    checkEdges('failmix run', snap, S.failmix, ['after', 'other', 'otherS']);
    const m = snap.nodes;
    await clipShot(page, 'failmix-states-crop', [m.okSrc.box, m.bad.box, m.join.box, m.after.box], { scale: 1.5 });
    await checkNoTooltip(page, 'failmix run', ['after', 'otherS']);
    // Positive control: a badge that exists does explain itself, so a missing tooltip above is not the hover failing.
    const controls = {};
    for (const [id, want] of [['join', /not run/i], ['okSrc', /succeeded/i]]) {
      const at = await partOf(page, id, 'icon');
      await parkMouse(page);
      controls[id] = at ? await hoverTips(page, at) : ['no icon'];
      if (id === 'join') await shot(page, 'failmix-skipped-tooltip');
      controls[`${id}Ok`] = controls[id].some((t) => want.test(t));
    }
    record('Tooltip', 'failmix run: control: the SKIPPED and SUCCESS badges do show their tooltip on hover', controls.joinOk && controls.okSrcOk, JSON.stringify(controls));
    await parkMouse(page);
  } finally { observeErrors('failmix run', errs); await browser.close(); }
}

async function scenarioCancelmix() {
  const { browser, page, errs } = await launch();
  try {
    const { rowIcon } = await openRun(page, 'cancelmix');
    const ids = ['slow', 'slowS', 'unrel', 'unrelS'];
    const snap = await snapshot(page, ids);
    await shot(page, 'cancelmix-viewer');
    checkNotRequested('cancelmix run', snap, ['unrel', 'unrelS']);
    checkControls('cancelmix run', snap, { cancelled: ['slow'] });
    checkRunIcons('cancelmix run', snap, rowIcon, { panel: 'CancelIcon', row: 'codicon-circle-slash' });
    checkEdges('cancelmix run', snap, S.cancelmix, ['unrel', 'unrelS']);
    // slowS never started: it has no status, so no caption, no icon, full opacity and a solid border; its width is that of a NOT_REQUESTED node of the same type.
    const never = snap.nodes.slowS; const left = snap.nodes.unrelS;
    const neverBad = [];
    if (!never) neverBad.push('slowS not on the canvas');
    else {
      if (never.caption) neverBad.push(`caption "${never.caption.text}"`);
      if (never.opacity !== '1' || never.borderStyle !== 'solid') neverBad.push(`opacity ${never.opacity}, border ${never.borderStyle}`);
      if ((never.badgeSvgs && never.badgeSvgs.length) || never.icons.some((i) => STATUS_ICONS.has(i)) || never.spinner) neverBad.push('a status icon or spinner');
    }
    record('Controls', 'cancelmix run: slowS, which never started, has no status caption or icon, opacity 1 and a solid border', !neverBad.length, neverBad.join(' | ') || JSON.stringify({ text: never.text }));
    record('Size', 'cancelmix run: a NOT_REQUESTED Conditional Splitter (unrelS) is as wide as the one that has no status (slowS)', !!never && !!left && never.width === left.width,
      `slowS ${never && never.width}x${never && never.height}, unrelS ${left && left.width}x${left && left.height} (the status caption is one line more)`);
    await clipShot(page, 'cancelmix-crop', [snap.nodes.slow.box, snap.nodes.slowS.box, snap.nodes.unrel.box, snap.nodes.unrelS.box], { scale: 1.5 });
    await checkNoTooltip(page, 'cancelmix run', ['unrel']);
    // Positive control: the CANCELLED badge explains itself on hover.
    const at = await partOf(page, 'slow', 'icon');
    await parkMouse(page);
    const tips = at ? await hoverTips(page, at) : ['no icon'];
    record('Tooltip', 'cancelmix run: control: the CANCELLED badge shows its tooltip on hover', tips.some((t) => /cancel/i.test(t)), JSON.stringify(tips));
    await parkMouse(page);
  } finally { observeErrors('cancelmix run', errs); await browser.close(); }
}

// ---------------------------------------------------------------------------------------------------- contrast
const parseColour = (s) => {
  const m = String(s || '').match(/^(?:rgba?\(|color\(srgb )\s*([\d.]+)[ ,]+([\d.]+)[ ,]+([\d.]+)(?:\s*[,/]\s*([\d.]+))?\)/);
  if (!m) return null;
  const k = String(s).startsWith('color(') ? 255 : 1;
  return { r: +m[1] * k, g: +m[2] * k, b: +m[3] * k, a: m[4] === undefined ? 1 : +m[4] };
};
const lin = (v) => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; };
const lum = (c) => 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
const ratio = (a, b) => { const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); };
/** `top` over `bottom` (both may have alpha), in sRGB like the browser composites. */
function over(top, bottom) {
  const a = top.a + bottom.a * (1 - top.a);
  if (a <= 0) return { r: 0, g: 0, b: 0, a: 0 };
  const mix = (t, b) => (t * top.a + b * bottom.a * (1 - top.a)) / a;
  return { r: mix(top.r, bottom.r), g: mix(top.g, bottom.g), b: mix(top.b, bottom.b), a };
}
const rgbText = (c) => `rgb(${Math.round(c.r)}, ${Math.round(c.g)}, ${Math.round(c.b)})`;
const round2 = (v) => Math.round(v * 100) / 100;

/**
 * WCAG contrast of a node's status caption against the node's own background, from its computed styles: `nominal` as if the node were not dimmed,
 * `rendered` with the wrapper opacity (the wrapper is one group: its background and its text are composited together, then faded over the canvas).
 */
function contrastOf(m) {
  const text = parseColour(m.caption && m.caption.color); const bg = parseColour(m.background);
  if (!text || !bg) return null;
  const o = parseFloat(m.opacity);
  let canvas = { r: 255, g: 255, b: 255, a: 1 };
  for (let i = m.behind.length - 1; i >= 0; i--) canvas = over(parseColour(m.behind[i]), canvas);
  const group = over(text, bg);
  const faded = (c) => ({ ...c, a: c.a * o });
  return {
    nominal: round2(ratio(over(group, canvas), over(bg, canvas))),
    rendered: round2(ratio(over(faded(group), canvas), over(faded(bg), canvas))),
    captionOver: rgbText(over(faded(group), canvas)), backgroundOver: rgbText(over(faded(bg), canvas)), canvas: rgbText(canvas),
  };
}

/** Minimal PNG reader (8-bit RGB or RGBA, no interlacing: what Chrome writes). */
function decodePng(buf) {
  let pos = 8; let width = 0; let height = 0; let depth = 0; let colour = 0; const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos); const type = buf.toString('ascii', pos + 4, pos + 8); const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') { width = data.readUInt32BE(0); height = data.readUInt32BE(4); depth = data[8]; colour = data[9]; } else if (type === 'IDAT') idat.push(data); else if (type === 'IEND') break;
    pos += 12 + len;
  }
  const bpp = colour === 6 ? 4 : colour === 2 ? 3 : 0;
  if (depth !== 8 || !bpp) throw new Error(`unsupported PNG (bit depth ${depth}, colour type ${colour})`);
  const raw = zlib.inflateSync(Buffer.concat(idat)); const stride = width * bpp; const out = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]; const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? out[y * stride + x - bpp] : 0; const b = y > 0 ? out[(y - 1) * stride + x] : 0; const c = x >= bpp && y > 0 ? out[(y - 1) * stride + x - bpp] : 0;
      let v = line[x];
      if (filter === 1) v += a; else if (filter === 2) v += b; else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) { const p = a + b - c; const pa = Math.abs(p - a); const pb = Math.abs(p - b); const pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      out[y * stride + x] = v & 255;
    }
  }
  return { width, height, bpp, data: out };
}

/** The caption's colours as rendered: the most frequent pixel colour is the background, the mean of the pixels farthest from it is the text. */
async function renderedContrast(page, box) {
  const clip = { x: Math.max(0, box.x - 1), y: Math.max(0, box.y - 1), width: Math.ceil(box.w + 2), height: Math.ceil(box.h + 2), scale: 4 };
  const png = decodePng(Buffer.from(await page.screenshot({ clip })));
  const { data, bpp } = png; const count = new Map();
  for (let i = 0; i < data.length; i += bpp) { const k = (data[i] << 16) | (data[i + 1] << 8) | data[i + 2]; count.set(k, (count.get(k) || 0) + 1); }
  let modal = 0; let best = 0;
  for (const [k, v] of count) if (v > best) { best = v; modal = k; }
  const bg = { r: (modal >> 16) & 255, g: (modal >> 8) & 255, b: modal & 255, a: 1 };
  const dist = (i) => Math.hypot(data[i] - bg.r, data[i + 1] - bg.g, data[i + 2] - bg.b);
  let far = 0;
  for (let i = 0; i < data.length; i += bpp) far = Math.max(far, dist(i));
  let n = 0; let r = 0; let g = 0; let b = 0;
  for (let i = 0; i < data.length; i += bpp) if (far > 0 && dist(i) >= far * 0.9) { n++; r += data[i]; g += data[i + 1]; b += data[i + 2]; }
  const text = n ? { r: r / n, g: g / n, b: b / n, a: 1 } : bg;
  return { ratio: round2(ratio(text, bg)), text: rgbText(text), background: rgbText(bg), farthest: Math.round(far) };
}

async function scenarioThemes() {
  const { browser, page, errs } = await launch();
  const ids = ['okSrc', 'bad', 'join', 'after', 'other', 'otherS'];
  const states = { SUCCESS: 'okSrc', FAILED: 'bad', SKIPPED: 'join', NOT_REQUESTED: 'after' };
  const table = [];
  try {
    await openRun(page, 'failmix');
    for (const theme of THEMES) {
      await setTheme(page, theme);
      await sleep(1000);
      const snap = await snapshot(page, ids);
      const slug = theme.toLowerCase().replace(/[^a-z]+/g, '-').replace(/^-|-$/g, '');
      await shot(page, `themes-${slug}`);
      const p = notRequestedProblems(snap, ['after', 'other', 'otherS']);
      const bad = Object.entries(p).flatMap(([k, v]) => v.map((x) => `${k}: ${x}`));
      record('Theme', `${theme}: NOT_REQUESTED nodes look plain: no caption, no icon, opacity 1, solid border`, !bad.length, bad.join(' | ') || `body ${snap.bodyClass.replace(/monaco-enable-motion underline-links linux /, '')}`);
      const row = { theme, textDisabled: snap.palette['text-disabled'], states: {} };
      for (const [state, id] of Object.entries(states)) {
        const m = snap.nodes[id];
        if (!m || !m.caption) { row.states[state] = null; continue; }
        const computed = contrastOf(m);
        const rendered = await renderedContrast(page, m.caption.box);
        row.states[state] = { captionColour: m.caption.color, opacity: m.opacity, background: m.background, ...computed, pixels: rendered };
      }
      table.push(row);
      observe(`contrast ${theme}`, row);
      if (theme.startsWith('Continuum')) {
        for (const [state, id] of Object.entries(states)) if (snap.nodes[id]) await clipShot(page, `themes-${slug}-${state.toLowerCase().replace('_', '-')}`, [snap.nodes[id].box], { pad: 6, scale: 3 });
      }
    }
  } finally {
    try { await setTheme(page, 'Continuum (Dark)'); record('Theme', 'the Theia colour theme is put back to Continuum (Dark)', true, ''); } catch (e) { record('Theme', 'the Theia colour theme is put back to Continuum (Dark)', false, String(e.message || e)); }
    observeErrors('themes', errs);
    await browser.close();
  }
  observe('contrast table (WCAG ratio of the caption against the node background; nominal = not dimmed, rendered = with the wrapper opacity, pixels = measured on a screenshot)',
    table.map((r) => ({ theme: r.theme, ...Object.fromEntries(Object.entries(r.states).map(([s, v]) => [s, v ? `${v.nominal} nominal / ${v.rendered} rendered / ${v.pixels.ratio} pixels` : 'n/a'])) })));
}

function writeObservations() {
  try { fs.writeFileSync(path.join(SHOT_DIR, `${SUITE}.json`), JSON.stringify({ runId, tenant: TENANT, workbench: WORKBENCH_URL, observations: OBS }, null, 1)); } catch (e) { console.log(`could not write the observations: ${e.message}`); }
}

await runScenarios(SUITE, [
  { name: 'setup', run: setup },
  { name: 'branch', run: scenarioBranch, requires: ['setup'] },
  { name: 'outputs', run: scenarioOutputs, requires: ['setup'] },
  { name: 'failmix', run: scenarioFailmix, requires: ['setup'] },
  { name: 'cancelmix', run: scenarioCancelmix, requires: ['setup'] },
  { name: 'themes', run: scenarioThemes, requires: ['setup'] },
]);
writeObservations();
finishSuite(SUITE);
