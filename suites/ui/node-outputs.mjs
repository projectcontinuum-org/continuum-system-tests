// Browser scenarios: the Node Outputs dialog of the run viewer reads a node's table by the run's workflow id (CONTNM-182).
//
// Run (workbench built WITH the CONTNM-182 changes serving; platform 0.0.23 from CONTNM-182 images via `make up`;
// streaming proxy in front of the workbench, see proxy.mjs):
//   WORKBENCH_URL=http://127.0.0.1:3002 PASSTHROUGH=1 SHOT_DIR=/abs/path/to/screenshots \
//     PUPPETEER_PATH=/abs/path/to/node_modules/puppeteer node suites/ui/node-outputs.mjs
// Env: see lib.mjs. ONLY=<comma list of editor,tree,oldrun,scheduled>; an unknown name exits 1. Needs Node 20+.
//   EDITOR_WORKSPACE=<folder as the workbench sees it> EDITOR_FILE=<.cwf in it with a CreateTable node "2">: the `editor`
//     scenario opens that file instead of writing one to docker/example-workflows/.ui-test-tmp (use it when the workbench runs
//     elsewhere, e.g. in a codespace, and cannot see this machine's folders).
//   `oldrun` rewrites one run into the shape a run stored before platform 0.0.23 has (see below), so it needs `docker`
//     (DOCKER_HOST; the Colima socket is used when it exists and DOCKER_HOST is unset) and the `aws` CLI on PATH, plus
//     MINIO_URL (default http://127.0.0.1:39000), MINIO_BUCKET (continuum-worker-storage), MINIO_BASE_PATH (workflow-data),
//     POSTGRES_CONTAINER (temporal-postgresql). Local compose stack only: it refuses any other API_SERVER_URL host.
// About 4 minutes. The workbench sends no x-continuum-user-id, so the runs are created as `anonymous` with names
// /systest/<runId>/...; runs cannot be deleted, the schedule is deleted in a finally.
//
// Scenarios:
//   editor    open a workflow, RUN, Open Viewer, double-click the CreateTable node: the request is
//             /api-server/api/v1/data/<workflowId from POST /workflow>/nodes/2/outputs/data?page=0&pageSize=25, rows show in
//             [data-testid=node-output-table] (the DataGrid root), the next page sends page=1 on the same path.
//   tree      the same for a finished run opened from the Workflow Runs tree (double-click the run).
//   oldrun    a FINISHED run is rewritten to look pre-upgrade: every stored reference becomes {remote}<other run id>/<node>/<file>
//             and its parquet files are moved to that key, so nothing is stored under the workflow id. The viewer must
//             still ask under the workflow id (never the run id of the reference), get 404 and show
//             [data-testid=node-output-unavailable] "Output not available", with no other console error.
//   scheduled a scheduled run (workflow id `<scheduleId>-<RFC 3339 time>`, contains ':'): the id is sent percent-encoded
//             (%3A) in the data path and rows show.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { API, WORKBENCH_URL, launch, record, shot, sleep, makeWorkspace, removeWorkspace, openWorkflow, openSideTab, runScenarios, finishSuite } from './lib.mjs';

const runId = Date.now().toString(36);
const FIXTURE = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../fixtures/workflows/anomaly-detector.json');
const fixture = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
const TABLE_NODE = '2'; // CreateTable: 1000 rows, ids 1..1000
const DATA_PATH = /\/api-server\/api\/v1\/data\/([^/]+)\/nodes\/([^/]+)\/outputs\/([^/?]+)\?(.*)$/;
const randomHex = (n) => crypto.randomBytes(n / 2).toString('hex');
const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

// ------------------------------------------------------------------------------------------------ platform (as `anonymous`)
async function api(method, p, body) {
  const r = await fetch(API + p, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json; try { json = JSON.parse(text); } catch { json = undefined; }
  return { status: r.status, json, text };
}
const model = (name) => ({ ...JSON.parse(JSON.stringify(fixture)), id: randomHex(64), name: `/systest/${runId}/${name}.cwf` });
async function startRun(name) {
  const r = await api('POST', '/api/v1/workflow', model(name));
  if (r.status !== 200 || !r.json?.workflowId) throw new Error(`start ${name}: ${r.status} ${r.text.slice(0, 200)}`);
  return r.json.workflowId;
}
async function waitFinished(workflowId, timeoutMs = 120000) {
  const end = Date.now() + timeoutMs; let rec;
  while (Date.now() < end) {
    const r = await api('GET', `/api/v1/workflow-runs/${encodeURIComponent(workflowId)}`);
    rec = r.json;
    if (rec && ['FINISHED', 'FAILED', 'CANCELLED', 'TERMINATED'].includes(rec.status) && Object.keys(rec.data?.nodeToOutputMap ?? {}).length) return rec;
    await sleep(1500);
  }
  throw new Error(`run ${workflowId} did not finish: ${rec?.status}`);
}
/** {node, port, ref} of every stored file reference in a run record. */
const storedRefs = (rec) => Object.entries(rec.data?.nodeToOutputMap ?? {}).flatMap(([node, ports]) =>
  Object.entries(ports ?? {}).filter(([, v]) => typeof v?.data === 'string' && v.data.startsWith('{remote}')).map(([port, v]) => ({ node, port, ref: v.data })));

// ------------------------------------------------------------------------------------------------ browser helpers
/** Records every node-output request of the page: {workflowId (decoded), rawId, nodeId, outputId, query, status}. */
function watchDataRequests(page) {
  const seen = [];
  page.on('response', (r) => {
    const m = r.url().match(DATA_PATH);
    if (m) seen.push({ rawId: m[1], workflowId: decodeURIComponent(m[1]), nodeId: m[2], outputId: m[3], query: m[4], status: r.status() });
  });
  return seen;
}
async function waitFor(fn, timeoutMs, stepMs = 300) {
  const end = Date.now() + timeoutMs;
  for (;;) { const v = await fn(); if (v || Date.now() > end) return v; await sleep(stepMs); }
}
const visibleRows = (page) => page.evaluate(() => [...document.querySelectorAll('.theia-TreeNode')].filter((e) => e.getBoundingClientRect().width > 0).map((e) => e.innerText.replace(/\s+/g, ' ').trim()));
async function clickRow(page, caption, { double = false } = {}) {
  await page.waitForFunction((t) => [...document.querySelectorAll('.theia-TreeNode')].some((e) => e.getBoundingClientRect().width > 0 && e.innerText.replace(/\s+/g, ' ').trim() === t), { timeout: 30000 }, caption);
  const h = await page.evaluateHandle((t) => [...document.querySelectorAll('.theia-TreeNode')].find((e) => e.getBoundingClientRect().width > 0 && e.innerText.replace(/\s+/g, ' ').trim() === t), caption);
  const bx = await h.asElement().boundingBox();
  await page.mouse.click(bx.x + 60, bx.y + bx.height / 2, double ? { count: 2 } : {});
  await sleep(1500);
}
const RUN_ROW = /\d{1,2}:\d{2}:\d{2}/; // run rows are labelled with a locale date and time, e.g. "1 Dec 2026, 22:08:00" or "Dec 1, 2026, 10:08:00 PM"

/** Open the Workflow Runs side panel once the shell is up (Theia needs a while after networkidle). */
async function showRunsPanel(page) {
  await page.waitForFunction(() => [...document.querySelectorAll('.lm-TabBar-tab')].some((e) => e.querySelector('.lm-TabBar-tabLabel')?.innerText.trim() === 'Workflow Runs' && e.getBoundingClientRect().width > 0), { timeout: 90000 });
  await sleep(1500);
  await openSideTab(page, 'Node Explorer'); await sleep(1500);
  await openSideTab(page, 'Workflow Runs'); await sleep(2500);
}

/**
 * Expand the folders of /systest/<runId>/ in the Workflow Runs tree. The tree merges a folder chain with one child into one
 * row ("systest/<runId>") but shows "systest" alone once other runs share it, so the segments are followed one row at a time.
 */
async function expandRunFolder(page) {
  const segments = ['systest', runId];
  let done = 0;
  while (done < segments.length) {
    const rows = await waitFor(async () => { const r = await visibleRows(page); return r.length && r; }, 30000);
    let matched = false;
    for (let n = segments.length; n > done; n--) {
      const caption = segments.slice(done, n).join('/');
      if ((rows || []).includes(caption)) { await clickRow(page, caption); done = n; matched = true; break; }
    }
    if (!matched) throw new Error(`Workflow Runs tree has no row for ${segments.slice(done).join('/')}: ${JSON.stringify(rows)}`);
  }
}

/** Workflow Runs tree: systest/<runId> -> <workflow> -> <group> -> the only run; double-click it to open the viewer. */
async function openRunFromTree(page, workflowName, group) {
  await showRunsPanel(page);
  await expandRunFolder(page);
  await clickRow(page, workflowName);
  const groups = await visibleRows(page);
  await clickRow(page, typeof group === 'function' ? group(groups) : group);
  const run = await waitFor(async () => (await visibleRows(page)).find((t) => RUN_ROW.test(t)), 20000);
  if (!run) throw new Error(`no run row under ${workflowName}: ${JSON.stringify(await visibleRows(page))}`);
  await clickRow(page, run, { double: true });
}

/** The node in the viewer tab (the last React Flow canvas in the DOM), once it shows a final status. */
async function viewerNode(page, nodeId, timeoutMs = 60000) {
  return waitFor(() => page.evaluate((id) => {
    const n = [...document.querySelectorAll(`.react-flow__node[data-id="${id}"]`)].filter((e) => e.getBoundingClientRect().width > 0).pop();
    if (!n || !/Success|Failed/.test(n.innerText)) return null;
    const r = n.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, text: n.innerText.replace(/\s+/g, ' ') };
  }, nodeId), timeoutMs, 500);
}

/** Double-click a node in the viewer and read the Node Outputs dialog once its table or message is there. */
async function openOutputs(page, nodeId) {
  const n = await viewerNode(page, nodeId);
  if (!n) throw new Error(`viewer node ${nodeId} never showed a final status`);
  await page.mouse.click(n.x, n.y, { count: 2 });
  await page.waitForSelector('.MuiDialog-root', { timeout: 20000 });
  await waitFor(() => page.evaluate(() => !!document.querySelector('[data-testid="node-output-unavailable"]')
    || [...document.querySelectorAll('[data-testid="node-output-table"] .MuiDataGrid-row')].length > 0), 30000);
  await sleep(800);
  return readDialog(page);
}
const readDialog = (page) => page.evaluate(() => {
  const d = document.querySelector('.MuiDialog-root');
  const grid = document.querySelector('[data-testid="node-output-table"]');
  const msg = document.querySelector('[data-testid="node-output-unavailable"]');
  const rows = grid ? [...grid.querySelectorAll('.MuiDataGrid-row')].map((r) => [...r.querySelectorAll('.MuiDataGrid-cell')].map((c) => c.innerText.trim())) : [];
  return {
    title: d?.querySelector('.MuiDialogTitle-root')?.innerText ?? null,
    gridIsRoot: !!grid && grid.classList.contains('MuiDataGrid-root'),
    gridClass: grid?.className.slice(0, 120) ?? null,
    rowCount: rows.length,
    firstRow: rows[0] ?? null,
    footer: grid?.querySelector('.MuiTablePagination-displayedRows')?.innerText ?? null,
    message: msg ? { text: msg.innerText.trim(), role: msg.getAttribute('role') } : null,
  };
});

/** AC-19 checks on an open dialog for `workflowId`; then turns the page and checks page 1. */
async function checkTableAndPaging(page, seen, workflowId, tag) {
  const d = await readDialog(page);
  const first = seen.find((s) => s.nodeId === TABLE_NODE);
  record('AC-19', `${tag}: the output is requested under the run's workflow id (/api-server/api/v1/data/<workflowId>/nodes/${TABLE_NODE}/outputs/data)`, !!first && first.workflowId === workflowId && first.outputId === 'data', JSON.stringify({ workflowId, requests: seen }));
  record('AC-19', `${tag}: the first request is page=0&pageSize=25 and answers 200`, !!first && /(^|&)page=0(&|$)/.test(first.query) && /pageSize=25/.test(first.query) && first.status === 200, JSON.stringify(first));
  record('AC-19', `${tag}: rows show in [data-testid=node-output-table] (footer 1–25 of 1000, first id 1)`, d.rowCount > 0 && d.firstRow?.[0] === '1' && /1–25 of 1000/.test(d.footer ?? ''), JSON.stringify({ rows: d.rowCount, first: d.firstRow, footer: d.footer }));
  record('AC-19', `${tag}: data-testid=node-output-table is on the DataGrid root (.MuiDataGrid-root)`, d.gridIsRoot, d.gridClass ?? 'no element');
  await shot(page, `${tag}-01-page0`);
  const before = seen.length;
  await page.click('[data-testid="node-output-table"] button[aria-label="Go to next page"]');
  await waitFor(() => page.evaluate(() => /26–50 of/.test(document.querySelector('[data-testid="node-output-table"] .MuiTablePagination-displayedRows')?.innerText ?? '')
    && document.querySelectorAll('[data-testid="node-output-table"] .MuiDataGrid-row').length > 0), 20000);
  await sleep(800);
  const d2 = await readDialog(page);
  const next = seen.slice(before).find((s) => /(^|&)page=1(&|$)/.test(s.query));
  record('AC-19', `${tag}: the next page sends page=1 to the same workflow-id path and shows rows 26-50`, !!next && next.workflowId === workflowId && next.nodeId === TABLE_NODE && next.status === 200 && d2.firstRow?.[0] === '26' && /26–50 of 1000/.test(d2.footer ?? ''), JSON.stringify({ next, first: d2.firstRow, footer: d2.footer }));
  await shot(page, `${tag}-02-page1`);
}

// ------------------------------------------------------------------------------------------------ scenarios
async function scenarioEditor() {
  let dir = process.env.EDITOR_WORKSPACE; let file = process.env.EDITOR_FILE; let local;
  if (!dir) {
    local = makeWorkspace(runId, 'outputs'); file = 'outputs.cwf';
    fs.writeFileSync(path.join(local, file), JSON.stringify(model('editor')));
  }
  const { browser, page } = await launch();
  try {
    const seen = watchDataRequests(page);
    let started;
    page.on('response', async (r) => { if (/\/api-server\/api\/v1\/workflow$/.test(new URL(r.url()).pathname) && r.request().method() === 'POST') started = (await r.json().catch(() => ({}))).workflowId; });
    if (local) await openWorkflow(page, local, file);
    else await openWorkflowAt(page, dir, file);
    await page.evaluate(() => [...document.querySelectorAll('button')].find((b) => /^\s*RUN/.test(b.innerText))?.click());
    const opened = await waitFor(() => page.evaluate(() => { const b = [...document.querySelectorAll('.theia-notification-list-item button')].find((x) => /Open Viewer/.test(x.innerText)); if (b) { b.click(); return true; } return false; }), 30000, 250);
    if (!opened || !started) throw new Error(`run did not start from the editor (Open Viewer: ${opened}, workflowId: ${started})`);
    console.log(`editor run workflowId=${started}`);
    await waitFinished(started);
    await openOutputs(page, TABLE_NODE);
    await checkTableAndPaging(page, seen, started, 'editor');
  } finally { await browser.close(); if (local && !process.env.KEEP) removeWorkspace(local); }
}

/** Like lib.openWorkflow, for a folder given as the workbench sees it (EDITOR_WORKSPACE). */
async function openWorkflowAt(page, dir, file) {
  await page.goto(WORKBENCH_URL + '/#' + dir, { waitUntil: 'networkidle2', timeout: 120000 });
  await page.waitForFunction(() => document.querySelector('.theia-app-shell, #theia-app-shell') && [...document.querySelectorAll('.lm-TabBar-tabLabel')].some((e) => e.innerText.trim() === 'Workflow Runs'), { timeout: 90000 });
  await sleep(3000);
  await page.evaluate(() => { [...document.querySelectorAll('button')].find((x) => x.innerText.includes('Yes, I trust'))?.click(); });
  await sleep(2000);
  // Theia binds quick open to Cmd+P when the browser reports a Mac, Ctrl+P elsewhere.
  const mod = (await page.evaluate(() => /Mac/.test(navigator.platform))) ? 'Meta' : 'Control';
  await page.keyboard.down(mod); await page.keyboard.press('KeyP'); await page.keyboard.up(mod);
  await sleep(800); await page.keyboard.type(file); await sleep(1200); await page.keyboard.press('Enter');
  await page.waitForSelector('.react-flow', { timeout: 40000 });
  await sleep(2500);
}

async function scenarioTree() {
  const workflowId = await startRun('tree');
  await waitFinished(workflowId);
  const { browser, page } = await launch();
  try {
    const seen = watchDataRequests(page);
    await page.goto(WORKBENCH_URL + '/', { waitUntil: 'networkidle2', timeout: 120000 });
    await openRunFromTree(page, 'tree', '(manual)');
    await openOutputs(page, TABLE_NODE);
    await checkTableAndPaging(page, seen, workflowId, 'tree');
  } finally { await browser.close(); }
}

// --- oldrun: make a FINISHED run look like one stored before platform 0.0.23
function oldRunTools() {
  const host = new URL(API).hostname;
  if (!['localhost', '127.0.0.1'].includes(host)) throw new Error(`oldrun rewrites a stored run and refuses a non-local API_SERVER_URL (${API})`);
  const colima = path.join(os.homedir(), '.colima/default/docker.sock');
  const env = { ...process.env, AWS_ACCESS_KEY_ID: process.env.MINIO_USER || 'minioadmin', AWS_SECRET_ACCESS_KEY: process.env.MINIO_PASSWORD || 'minioadmin', AWS_DEFAULT_REGION: 'us-east-2' };
  if (!env.DOCKER_HOST && fs.existsSync(colima)) env.DOCKER_HOST = 'unix://' + colima;
  const minio = process.env.MINIO_URL || 'http://127.0.0.1:39000';
  const bucket = process.env.MINIO_BUCKET || 'continuum-worker-storage';
  const base = process.env.MINIO_BASE_PATH || 'workflow-data';
  const pg = process.env.POSTGRES_CONTAINER || 'temporal-postgresql';
  return {
    move: (fromKey, toKey) => execFileSync('aws', ['--endpoint-url', minio, 's3', 'mv', `s3://${bucket}/${base}/${fromKey}`, `s3://${bucket}/${base}/${toKey}`], { env, stdio: 'pipe' }).toString(),
    // `aws s3 ls` exits 1 with no output when nothing is under the prefix: that is an empty list, not an error.
    list: (prefix) => {
      try { return execFileSync('aws', ['--endpoint-url', minio, 's3', 'ls', '--recursive', `s3://${bucket}/${base}/${prefix}/`], { env, stdio: 'pipe' }).toString().trim(); }
      catch (e) { if (e.status === 1 && !String(e.stdout ?? '').trim() && !String(e.stderr ?? '').trim()) return ''; throw e; }
    },
    sql: (statement) => execFileSync('docker', ['exec', '-i', pg, 'psql', '-v', 'ON_ERROR_STOP=1', '-U', 'temporal', '-d', 'continuum', '-At'], { env, input: statement, stdio: ['pipe', 'pipe', 'pipe'] }).toString().trim(),
  };
}

async function scenarioOldRun() {
  const tools = oldRunTools();
  const workflowId = await startRun('oldrun');
  const rec = await waitFinished(workflowId);
  await sleep(3000); // the bridge has written its last update of a finished run
  const legacyRunId = crypto.randomUUID(); // what a pre-0.0.23 worker put first: the Temporal run id, not the workflow id
  const data = JSON.parse(tools.sql(`select data::text from workflow_runs where workflow_id = '${workflowId}'`));
  const refs = storedRefs(rec);
  for (const { node, port, ref } of refs) {
    const rel = ref.slice('{remote}'.length); // <workflowId>/<node>/<file>
    const [, , fileName] = rel.split('/');
    tools.move(rel, `${legacyRunId}/${node}/${fileName}`);
    data.nodeToOutputMap[node][port].data = `{remote}${legacyRunId}/${node}/${fileName}`;
  }
  const json = JSON.stringify(data);
  if (json.includes('$oldrun$')) throw new Error('record contains the SQL quote tag');
  tools.sql(`update workflow_runs set data = $oldrun$${json}$oldrun$::jsonb where workflow_id = '${workflowId}';`);
  const after = (await api('GET', `/api/v1/workflow-runs/${encodeURIComponent(workflowId)}`)).json;
  const afterRefs = storedRefs(after);
  console.log(`oldrun workflowId=${workflowId} legacy run id=${legacyRunId} refs=${afterRefs.map((r) => r.ref).join(',')}`);
  record('AC-20', 'setup: the FINISHED run now looks pre-upgrade (every stored reference starts with another run id; nothing is stored under the workflow id; the files exist under the run id)',
    after.status === 'FINISHED' && afterRefs.length === refs.length && afterRefs.every((r) => r.ref.startsWith(`{remote}${legacyRunId}/`)) && tools.list(workflowId) === '' && tools.list(legacyRunId).split('\n').length === refs.length,
    JSON.stringify({ status: after.status, refs: afterRefs.map((r) => r.ref) }));
  const apiRead = await api('GET', `/api/v1/data/${encodeURIComponent(workflowId)}/nodes/${TABLE_NODE}/outputs/data?page=0&pageSize=25`);
  record('AC-20', 'API: the owner gets 404 for that run\'s output by its workflow id', apiRead.status === 404, `${apiRead.status} ${apiRead.text.slice(0, 160)}`);

  const expected404 = new RegExp(`^http 404 GET \\S*/api-server/api/v1/data/${workflowId}/nodes/[^/]+/outputs/`);
  const { browser, page, errs } = await launch({ allow: [expected404] });
  try {
    const seen = watchDataRequests(page);
    await page.goto(WORKBENCH_URL + '/', { waitUntil: 'networkidle2', timeout: 120000 });
    await openRunFromTree(page, 'oldrun', '(manual)');
    const d = await openOutputs(page, TABLE_NODE);
    await sleep(1500); // give a late rejection time to surface
    const req = seen.find((s) => s.nodeId === TABLE_NODE);
    record('AC-20', 'the viewer asks under the run\'s workflow id, never under the run id in the stored reference, and gets 404', !!req && req.workflowId === workflowId && !seen.some((s) => s.workflowId === legacyRunId) && req.status === 404, JSON.stringify({ workflowId, legacyRunId, requests: seen }));
    record('AC-20', 'the dialog shows [data-testid=node-output-unavailable] role=status "Output not available" instead of the table', d.message?.text === 'Output not available' && d.message?.role === 'status' && d.rowCount === 0, JSON.stringify(d));
    const other = errs.filter((e) => !expected404.test(e) && !/^pageerror view container is disposed/.test(e) && !/favicon/.test(e));
    record('AC-20', 'no unhandled error, rejection or other console error while the 404 is shown (only the expected 404 response itself)', other.length === 0, JSON.stringify(errs));
    await shot(page, 'oldrun-01-output-not-available');
  } finally { await browser.close(); }
}

async function scenarioScheduled() {
  const name = `c182-sched-${runId}`;
  const created = await api('POST', '/api/v1/workflow/schedule', { name, cronExpression: '0 0 1 1 *', continuumWorkflowModel: model('scheduled') });
  const scheduleId = created.json?.scheduleId;
  if (created.status !== 201 || !scheduleId) throw new Error(`schedule create: ${created.status} ${created.text.slice(0, 200)}`);
  try {
    const trig = await api('POST', `/api/v1/workflow/schedule/${scheduleId}/trigger`);
    if (trig.status !== 204) throw new Error(`trigger: ${trig.status}`);
    const run = await waitFor(async () => (await api('GET', `/api/v1/workflow-runs?filter=${encodeURIComponent(`scheduleId==${scheduleId}`)}`)).json?.content?.[0], 30000, 1000);
    if (!run) throw new Error('the triggered schedule produced no run');
    const workflowId = run.workflowId;
    await waitFinished(workflowId);
    console.log(`scheduled run workflowId=${workflowId}`);
    record('AC-19', 'setup: the scheduled run\'s workflow id contains ":"', workflowId.includes(':'), workflowId);
    const { browser, page } = await launch();
    try {
      const seen = watchDataRequests(page);
      await page.goto(WORKBENCH_URL + '/', { waitUntil: 'networkidle2', timeout: 120000 });
      await sleep(5000);
      await openRunFromTree(page, 'scheduled', (groups) => (groups.includes(name) ? name : '(manual)'));
      await openOutputs(page, TABLE_NODE);
      const req = seen.find((s) => s.nodeId === TABLE_NODE);
      record('AC-19', 'scheduled: the ":" of the workflow id is sent percent-encoded (%3A) in the data path', !!req && req.rawId === encodeURIComponent(workflowId) && req.rawId.includes('%3A'), JSON.stringify(req));
      await checkTableAndPaging(page, seen, workflowId, 'scheduled');
    } finally { await browser.close(); }
  } finally {
    const del = await api('DELETE', `/api/v1/workflow/schedule/${scheduleId}`);
    if (del.status !== 204) console.warn(`could not delete schedule ${scheduleId}: ${del.status}`);
  }
}

await runScenarios('node-outputs', [
  { name: 'editor', run: scenarioEditor },
  { name: 'tree', run: scenarioTree },
  { name: 'oldrun', run: scenarioOldRun },
  { name: 'scheduled', run: scenarioScheduled },
]);
finishSuite('node-outputs');
