// Browser scenarios: a schedule is stored under its own label and the workflow's real path, and the workbench finds a
// workflow's schedules and groups its runs by the fields the API returns (no name encoded into the workflow path).
//
// Run (compose workbench built WITH these changes serving; stack from `make up`; see the README, "Browser (UI) suites"):
//   node suites/ui/schedule-groups.mjs            # or ONLY=<comma list of create,manage,groups,paging,workflows,uri-colon>; an unknown name exits 1
// Env: see lib.mjs. KEEP=1 keeps the temporary workspace. About 4 minutes. Everything runs as the `anonymous` tenant (the workbench
// sends no x-continuum-user-id) under /systest/<runId>/ names or the temporary workspace; runs cannot be deleted, every schedule
// is deleted in a finally. All schedules use a cron that never fires: only the scenario's own triggers start runs.
//
// Scenarios:
//   create  open a workflow in the editor and schedule it from the dialog with the generated label: the stored schedule's name is
//           that label, its workflow name is the file's real path, nothing contains ".schedule", the dialog has no "Stored as" text.
//   manage  Manage Schedules lists only the open workflow's schedules (not those of a workflow whose path is a prefix, and not one
//           merely named like it), with the columns Name/Cron/Time zone/Status/Next run and the plain label as Name; the Runs
//           tree's right-click "Pause All Schedules" / "Resume All Schedules" touch exactly that workflow's schedules.
//   groups  one workflow with a direct run and runs of two schedules and of a schedule named like its workflow: one workflow
//           node, one group per schedule (captioned with its name) and "(manual / deleted schedules)", each with its own runs;
//           after one schedule is deleted its runs are in the manual group and its group is gone.
//   paging  a schedule with 11 runs at page size 10: the group shows 10 runs and "Load more...", which adds the 11th and leaves
//           another group unchanged.
//   workflows  21 workflows at page size 10 (`<runId>/sub-a/wf-00..10`, `<runId>/sub-b/wf-11..20`: the sorted pages split folder sub-a): the
//           top-level "Load more..." appends page 1, 2, ... once each until all are listed; after every click each folder is one row, no node
//           id is shown twice, a folder that was open is still open, and sub-a shows all 11 workflows; a workflow of the last page opens its
//           group and run; Refresh and a page-size change reload from page 0 and the tree holds exactly the workflows of that page.
//   uri-colon  runs of the workflow named `a:b/<runId>/colon.cwf` (a colon in the first segment) and of normally named workflows laid out so
//           that two top-level folders ("a:b", "systest") each hold a nested folder named <runId> (two workflows each) and an "other-<runId>"
//           folder: the Runs tree shows "a:b" whole (no "a" / "a:" scheme row), every folder id carries its full path, BOTH <runId> branches
//           expand to their workflows and runs (a nested folder name shared by two parents must not mix them up), and the colon run opens in
//           the viewer. Then "Open in Editor" (context menu) on the colon workflow requests file:///a%3Ab/<runId>/colon.cwf (read from the new
//           editor tab's id and the file system's "no such file" error; the file is not in the workspace), never file:///b/...; the normal
//           name /systest/<runId>/colon-control.cwf is the control.
import fs from 'node:fs';
import path from 'node:path';
import { WORKBENCH_URL, MANUAL_GROUP_LABEL, launch, record, shot, sleep, makeWorkspace, removeWorkspace, workbenchPath, openWorkflow,
  runScenarios, finishSuite, waitFor, visibleRows, clickRow, RUN_ROW, showRunsPanel, expandRunFolder, expandCollapsedRow } from './lib.mjs';
import { startRun, waitRunEnded, listSchedules, scheduleFixtures, workflowModel, api } from './platform-api.mjs';

const runId = Date.now().toString(36);
const apiPath = (name) => `/systest/${runId}/${name}.cwf`;
const TABLE_COLUMNS = ['Name', 'Cron', 'Time zone', 'Status', 'Next run'];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
/** The Runs tree renders only the rows in view: scenarios that read a whole tree use a tall viewport. */
const TALL_VIEWPORT = 2000;
/** Deep equality that ignores object key order (group counts are keyed by caption, in tree order). */
const sameEntries = (a, b) => same(Object.entries(a).sort(([x], [y]) => x.localeCompare(y)), Object.entries(b).sort(([x], [y]) => x.localeCompare(y)));

// ------------------------------------------------------------------------------------------------ browser helpers
/** Click the visible element matching `selector` whose text matches `pattern`, with a real mouse click. */
async function clickText(page, selector, pattern) {
  const at = await waitFor(() => page.evaluate((sel, src, flags) => {
    const re = new RegExp(src, flags);
    const el = [...document.querySelectorAll(sel)].find((e) => e.getBoundingClientRect().width > 0 && re.test(e.innerText.replace(/\s+/g, ' ').trim()));
    const r = el?.getBoundingClientRect();
    return r ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
  }, selector, pattern.source, pattern.flags), 20000);
  if (!at) throw new Error(`nothing matching ${selector} with text ${pattern}`);
  await page.mouse.click(at.x, at.y);
  await sleep(800);
}

/** Open the editor's schedule menu (the arrow next to RUN) and pick an entry ("Schedule Workflow..." or "Manage Schedules..."). */
async function openScheduleDialog(page, entry) {
  await page.waitForSelector('button[aria-label="schedule workflow options"]', { timeout: 20000 });
  await page.click('button[aria-label="schedule workflow options"]');
  await sleep(600);
  await clickText(page, 'li[role="menuitem"]', entry);
  await page.waitForSelector('.MuiDialog-root', { timeout: 20000 });
  await sleep(800);
}

const closeDialog = async (page) => { await page.click('.MuiDialog-root button[aria-label="close"]'); await sleep(800); };

/** The "Schedule name" field of the New Schedule tab: its value, its helper text and all dialog text. */
const readNewScheduleTab = (page) => page.evaluate(() => {
  const dialog = document.querySelector('.MuiDialog-root');
  const field = [...dialog.querySelectorAll('.MuiFormControl-root')].find((f) => /^Schedule name/.test(f.querySelector('label')?.innerText ?? ''));
  return { value: field?.querySelector('input')?.value ?? null, helper: field?.querySelector('.MuiFormHelperText-root')?.innerText ?? null, text: dialog.innerText };
});

/** Manage Schedules: the column titles and the Name cell of every row. */
const readScheduleGrid = (page) => page.evaluate(() => ({
  columns: [...document.querySelectorAll('.MuiDialog-root .MuiDataGrid-columnHeaderTitle')].map((e) => e.innerText.trim()).filter(Boolean),
  names: [...document.querySelectorAll('.MuiDialog-root .MuiDataGrid-row [data-field="name"]')].map((e) => e.innerText.trim()),
}));

/**
 * Open the Workflow Runs tree down to the workflow row. With `sinceMs` the toolbar is first narrowed to the runs of this scenario,
 * because a stack that has run the suites before holds more folders (and more workflows than one page) in the default 24 hours.
 */
async function openWorkflowNode(page, name, sinceMs) {
  await showRunsPanel(page);
  if (sinceMs !== undefined) await showOnlyRunsSince(page, sinceMs);
  await expandRunFolder(page, runId);
  await clickRow(page, name);
}

/** Group captions under the opened workflow row, with the run rows and "Load more..." row that follow each. */
function groupRows(rows, captions) {
  const result = {};
  for (const caption of captions) {
    const at = rows.indexOf(caption);
    if (at < 0) { result[caption] = null; continue; }
    let runs = 0; let loadMore = false;
    for (let i = at + 1; i < rows.length; i++) {
      if (RUN_ROW.test(rows[i])) runs++;
      else if (rows[i] === 'Load more...') loadMore = true;
      else break;
    }
    result[caption] = { runs, loadMore };
  }
  return result;
}

/** Expand the groups one by one and read each group's runs. */
async function expandGroups(page, captions) {
  for (const caption of captions) await clickRow(page, caption);
  return groupRows(await visibleRows(page), captions);
}

async function rightClickRow(page, caption) {
  const at = await page.evaluate((t) => {
    const el = [...document.querySelectorAll('.theia-TreeNode')].find((e) => e.getBoundingClientRect().width > 0 && e.innerText.replace(/\s+/g, ' ').trim() === t);
    const r = el?.getBoundingClientRect();
    return r ? { x: r.x + 60, y: r.y + r.height / 2 } : null;
  }, caption);
  if (!at) throw new Error(`no tree row "${caption}"`);
  await page.mouse.click(at.x, at.y, { button: 'right' });
  await sleep(800);
}

const bodyText = (page) => page.evaluate(() => document.body.innerText);

// ------------------------------------------------------------------------------------------------ scenarios
async function scenarioCreate() {
  const dir = makeWorkspace(runId, 'sched-create');
  const file = 'create.cwf';
  fs.writeFileSync(path.join(dir, file), JSON.stringify(workflowModel('/ignored-the-editor-names-the-workflow-after-the-file')));
  const expectedPath = `${workbenchPath(dir)}/${file}`;
  const { browser, page } = await launch();
  try {
    await openWorkflow(page, dir, file);
    await openScheduleDialog(page, /^Schedule Workflow/);
    const before = await readNewScheduleTab(page);
    record('AC-10', 'create: the dialog offers a generated label made of letters and digits only', /^[A-Za-z0-9]+$/.test(before.value ?? ''), JSON.stringify(before.value));
    record('AC-1', 'create: the dialog shows no "Stored as" text and says "Letters and digits only"', !/Stored as/i.test(before.text) && before.helper === 'Letters and digits only', JSON.stringify({ helper: before.helper }));
    await shot(page, 'schedule-groups-create-dialog');
    await clickText(page, '.MuiDialogActions-root button', /Schedule Workflow/i); // the button text is upper-cased by CSS
    const stored = await waitFor(async () => (await listSchedules()).find((s) => s.continuumWorkflowModel?.name === expectedPath), 20000, 500);
    record('AC-1', 'create: the schedule is stored under the workflow\'s real file path', !!stored, `expected workflow name ${expectedPath}`);
    record('AC-1', 'create: the schedule\'s name is the label the dialog showed', stored?.name === before.value, JSON.stringify({ name: stored?.name, label: before.value }));
    record('AC-1', 'create: nothing in the stored schedule contains ".schedule"', !!stored && !JSON.stringify(stored).includes('.schedule'), '');
  } finally {
    await browser.close();
    for (const s of await listSchedules()) if (s.continuumWorkflowModel?.name === expectedPath) await api('DELETE', `/api/v1/workflow/schedule/${s.scheduleId}`);
    if (!process.env.KEEP) removeWorkspace(dir);
  }
}

async function scenarioManage() {
  const dir = makeWorkspace(runId, 'sched-manage');
  const fixtures = scheduleFixtures();
  const a = `${workbenchPath(dir)}/a.cwf`; // the workflow open in the editor
  const aChild = `${workbenchPath(dir)}/a.cwf/child.cwf`; // its path is a prefix of this one
  fs.writeFileSync(path.join(dir, 'a.cwf'), JSON.stringify(workflowModel(a)));
  const names = { a1: `Ma1${runId}`, a2: `Ma2${runId}`, child: `Mc${runId}`, decoy: a };
  try {
    await fixtures.create({ name: names.a1, workflowPath: a });
    await fixtures.create({ name: names.a2, workflowPath: a });
    await fixtures.create({ name: names.child, workflowPath: aChild });
    await fixtures.create({ name: names.decoy, workflowPath: aChild }); // named like workflow A, but runs another workflow
    const { browser, page } = await launch({ height: TALL_VIEWPORT });
    try {
      await openWorkflow(page, dir, 'a.cwf');
      await openScheduleDialog(page, /^Manage Schedules/);
      const grid = await waitFor(async () => { const g = await readScheduleGrid(page); return g.names.length >= 2 && g; }, 20000, 500) || await readScheduleGrid(page);
      record('AC-2', 'manage: only the schedules of this workflow are listed (not a workflow it is a path prefix of, not a schedule named like it)', same([...grid.names].sort(), [names.a1, names.a2].sort()), JSON.stringify(grid.names));
      record('AC-10', 'manage: the columns are Name, Cron, Time zone, Status, Next run (no Workflow column); Name is the plain label', same(grid.columns, TABLE_COLUMNS) && grid.names.every((n) => /^[A-Za-z0-9]+$/.test(n)), JSON.stringify(grid.columns));
      await shot(page, 'schedule-groups-manage-dialog');
      await closeDialog(page);
      await pauseAndResumeAll(page, fixtures);
    } finally { await browser.close(); }
  } finally { await fixtures.cleanup(); if (!process.env.KEEP) removeWorkspace(dir); }
}

/** Right-click workflow P in the Runs tree: Pause All / Resume All touch P's schedules and no other workflow's. */
async function pauseAndResumeAll(page, fixtures) {
  const p = apiPath('manage-p'); const q = apiPath('manage-q');
  const ids = [
    await fixtures.create({ name: `Mp1${runId}`, workflowPath: p }),
    await fixtures.create({ name: `Mp2${runId}`, workflowPath: p }),
  ];
  const other = await fixtures.create({ name: p, workflowPath: q }); // named like workflow P, runs workflow Q
  const startedAt = Date.now();
  await startRun(p); await startRun(q); // a workflow shows in the tree once it has a run
  const paused = async () => Object.fromEntries((await listSchedules()).map((s) => [s.scheduleId, s.paused]));
  await showRunsPanel(page);
  // The tree was loaded when the workbench opened, before these runs existed: narrowing the time window reloads it.
  await showOnlyRunsSince(page, startedAt);
  await expandRunFolder(page, runId);
  await clickRow(page, 'manage-p');
  await rightClickRow(page, 'manage-p');
  await clickText(page, '.lm-Menu-item, .p-Menu-item', /Pause All Schedules/);
  const afterPause = await waitFor(async () => { const s = await paused(); return ids.every((id) => s[id] === true) && s; }, 15000, 500) || await paused();
  record('AC-3', 'manage: "Pause All Schedules" on the workflow pauses its schedules and leaves a schedule of another workflow alone', ids.every((id) => afterPause[id] === true) && afterPause[other] === false, JSON.stringify(afterPause));
  record('AC-3', 'manage: the message reports 2 paused schedules', /Paused 2 schedules/.test(await bodyText(page)), '');
  await rightClickRow(page, 'manage-p');
  await clickText(page, '.lm-Menu-item, .p-Menu-item', /Resume All Schedules/);
  const afterResume = await waitFor(async () => { const s = await paused(); return ids.every((id) => s[id] === false) && s; }, 15000, 500) || await paused();
  record('AC-3', 'manage: "Resume All Schedules" resumes them again and still leaves the other workflow alone', ids.every((id) => afterResume[id] === false) && afterResume[other] === false, JSON.stringify(afterResume));
  await shot(page, 'schedule-groups-manage-tree');
}

async function scenarioGroups() {
  const fixtures = scheduleFixtures();
  const workflow = apiPath('groups');
  const names = { one: `Alpha${runId}`, two: `Beta${runId}`, knime: workflow }; // the last is the shape the KNIME scheduler creates
  const startedAt = Date.now();
  try {
    await startRun(workflow);
    const one = await fixtures.create({ name: names.one, workflowPath: workflow });
    const two = await fixtures.create({ name: names.two, workflowPath: workflow });
    const knime = await fixtures.create({ name: names.knime, workflowPath: workflow });
    await fixtures.trigger(one, 2); await fixtures.trigger(two); await fixtures.trigger(knime);
    const captions = [names.one, names.two, names.knime, MANUAL_GROUP_LABEL].sort((x, y) => (x === MANUAL_GROUP_LABEL) - (y === MANUAL_GROUP_LABEL) || x.toLowerCase().localeCompare(y.toLowerCase()));

    let session = await launch({ height: TALL_VIEWPORT });
    try {
      await session.page.goto(WORKBENCH_URL + '/', { waitUntil: 'networkidle2', timeout: 120000 });
      await openWorkflowNode(session.page, 'groups', startedAt);
      const rows = await visibleRows(session.page);
      record('AC-4', 'groups: manual and scheduled runs of the workflow are under one workflow node', rows.filter((r) => r === 'groups').length === 1, JSON.stringify(rows));
      const counts = await expandGroups(session.page, captions);
      const shown = (await visibleRows(session.page)).filter((r) => captions.includes(r));
      record('AC-4', 'groups: one group per schedule (captioned with its name) plus "(manual / deleted schedules)", sorted by label with the manual group last', same(shown, captions), JSON.stringify(shown));
      record('AC-4', 'groups: each group holds its own runs (Alpha 2, Beta 1, the workflow-named schedule 1, manual 1)', sameEntries(counts, { [names.one]: { runs: 2, loadMore: false }, [names.two]: { runs: 1, loadMore: false }, [names.knime]: { runs: 1, loadMore: false }, [MANUAL_GROUP_LABEL]: { runs: 1, loadMore: false } }), JSON.stringify(counts));
      record('AC-12', 'groups: a schedule named like its workflow has its own group, its run is not in the manual group', counts[names.knime]?.runs === 1 && counts[MANUAL_GROUP_LABEL]?.runs === 1, JSON.stringify(counts));
      await shot(session.page, 'schedule-groups-groups');
    } finally { await session.browser.close(); }

    await fixtures.remove(one);
    session = await launch({ height: TALL_VIEWPORT });
    try {
      await session.page.goto(WORKBENCH_URL + '/', { waitUntil: 'networkidle2', timeout: 120000 });
      await openWorkflowNode(session.page, 'groups', startedAt);
      const after = [names.two, names.knime, MANUAL_GROUP_LABEL].sort((x, y) => (x === MANUAL_GROUP_LABEL) - (y === MANUAL_GROUP_LABEL) || x.toLowerCase().localeCompare(y.toLowerCase()));
      const counts = await expandGroups(session.page, after);
      const rows = await visibleRows(session.page);
      record('AC-7', 'groups: after its schedule is deleted, the group is gone', !rows.includes(names.one), JSON.stringify(rows));
      record('AC-7', 'groups: its 2 runs now sit in "(manual / deleted schedules)" with the direct run (3 runs); the other groups are unchanged', counts[MANUAL_GROUP_LABEL]?.runs === 3 && counts[names.two]?.runs === 1 && counts[names.knime]?.runs === 1, JSON.stringify(counts));
      await shot(session.page, 'schedule-groups-deleted');
    } finally { await session.browser.close(); }
  } finally { await fixtures.cleanup(); }
}

/** Set the Workflow Runs toolbar's page size (the select next to the time presets) and wait for the tree to reload. */
async function setPageSize(page, size) {
  await clickText(page, '.workflow-runs-toolbar .MuiSelect-select', /^\d+$/);
  await clickText(page, 'li[role="option"]', new RegExp(`^${size}$`));
  await sleep(2500);
}

/**
 * The page size also pages the workflow list itself (10 workflows per page), and a stack that has seen earlier suite runs has
 * far more than 10 workflows in the last 24 hours, so this run's workflow would be off the first page. Narrow the toolbar's time
 * range to the minutes since `sinceMs` (Custom preset, From/To fields) so only this scenario's workflow is listed.
 */
async function showOnlyRunsSince(page, sinceMs) {
  await clickText(page, '.workflow-runs-toolbar button', /^Custom$/);
  const fill = (label, ms) => page.evaluate((text, at) => {
    const pad = (n) => String(n).padStart(2, '0');
    const d = new Date(at);
    const value = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
    const field = [...document.querySelectorAll('.workflow-runs-toolbar .MuiFormControl-root')].find((f) => f.querySelector('label')?.innerText.trim() === text);
    const input = field.querySelector('input');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }, label, ms);
  await fill('From', sinceMs - 60_000);
  await sleep(1500);
  await fill('To', Date.now() + 10 * 60_000);
  await sleep(2500);
}

async function scenarioPaging() {
  const fixtures = scheduleFixtures();
  const workflow = apiPath('paging');
  const names = { big: `Big${runId}`, small: `Small${runId}` };
  const startedAt = Date.now();
  try {
    const big = await fixtures.create({ name: names.big, workflowPath: workflow });
    const small = await fixtures.create({ name: names.small, workflowPath: workflow });
    await fixtures.trigger(big, 11); await fixtures.trigger(small);
    const { browser, page } = await launch({ height: TALL_VIEWPORT });
    try {
      await page.goto(WORKBENCH_URL + '/', { waitUntil: 'networkidle2', timeout: 120000 });
      await showRunsPanel(page);
      await setPageSize(page, 10);
      await showOnlyRunsSince(page, startedAt);
      await expandRunFolder(page, runId);
      await clickRow(page, 'paging');
      const first = await expandGroups(page, [names.big, names.small]);
      record('AC-5', 'paging: at page size 10 the 11-run group shows 10 runs and "Load more..."; the one-run group shows no "Load more..."', same(first, { [names.big]: { runs: 10, loadMore: true }, [names.small]: { runs: 1, loadMore: false } }), JSON.stringify(first));
      await shot(page, 'schedule-groups-paging-before');
      const runPageRequests = [];
      page.on('request', (r) => { if (/\/api\/v1\/workflow-runs\?/.test(r.url())) runPageRequests.push(decodeURIComponent(r.url())); });
      await clickRow(page, 'Load more...');
      const nextPage = await waitFor(() => runPageRequests.some((u) => /[?&]page=1(&|$)/.test(u)), 10000, 300);
      const nextPageRequests = runPageRequests.filter((u) => /[?&]page=1(&|$)/.test(u));
      record('AC-5', '"Load more..." asks for page 1 of that group only (its scheduleId filter, same workflow, page size 10)', !!nextPage && nextPageRequests.length === 1 && nextPageRequests[0].includes(`workflowUri=="${workflow}";scheduleId=="${big}"`) && /[?&]size=10(&|$)/.test(nextPageRequests[0]), JSON.stringify(nextPageRequests));
      const both = [names.big, names.small];
      const second = await waitFor(async () => { const g = groupRows(await visibleRows(page), both); return g[names.big]?.runs === 11 && g; }, 15000, 500) || groupRows(await visibleRows(page), both);
      record('AC-5', '"Load more..." adds the 11th run to that group only and the link goes away; the other group is unchanged', same(second, { [names.big]: { runs: 11, loadMore: false }, [names.small]: { runs: 1, loadMore: false } }), JSON.stringify(second));
      await shot(page, 'schedule-groups-paging-after');
    } finally { await browser.close(); }
  } finally { await fixtures.cleanup(); }
}

/**
 * The workflow list itself pages at the toolbar's page size: 21 workflows (plus whatever else ran in the time window) at page
 * size 10 are at least three pages, and each click on the top-level "Load more..." must append the next page (page=1, page=2, ...,
 * never the same page twice) until every workflow is listed and the link is gone.
 *
 * The URIs come back sorted, so a folder is split across pages: the 21 workflows are `<runId>/sub-a/wf-00..10` (11 of them: any 11
 * consecutive sorted URIs cross a page boundary, whatever else is in the window) and `<runId>/sub-b/wf-11..20`. After every "Load more..."
 * the tree is the one a single big page would give: exactly one row per folder, every node id unique, a folder that was open stays
 * open, and in the end every workflow is there. Then Refresh and a page-size change must reload from page 0 with no row left over.
 */
async function scenarioWorkflowPaging() {
  const startedAt = Date.now();
  const total = 21;
  const own = `systest/${runId}`;
  const names = Array.from({ length: total }, (_, n) => `${n <= 10 ? 'sub-a' : 'sub-b'}/wf-${String(n).padStart(2, '0')}`);
  const uris = names.map((name) => apiPath(name));
  const runIds = await Promise.all(uris.map((uri) => startRun(uri)));
  /** Folders on the way to (and in) this run's workflows: `systest`, `systest/<runId>`, `systest/<runId>/sub-*`. */
  const isOwnFolder = (id) => { const p = id?.startsWith('folder:') ? id.slice(7) : null; return p !== null && (`${own}/`.startsWith(`${p}/`) || p.startsWith(own)); };
  const ownWorkflow = (id) => !!id && id.startsWith(`workflow:/${own}/sub-`);
  /** Open collapsed folder rows (never workflow rows: their group rows would bring "Load more..." rows of their own), leaving `skip` alone. */
  const expandFolders = async (page, { skip = new Set(), onlyOwn = true } = {}) => {
    for (let i = 0; i < 80; i++) {
      const next = (await treeNodes(page)).find((n) => n.state === 'collapsed' && /^folder:/.test(n.id) && (!onlyOwn || isOwnFolder(n.id)) && !skip.has(n.id));
      if (!next) return;
      await clickNode(page, next.id);
    }
    throw new Error('Workflow Runs tree: folders kept opening (80 clicks)');
  };
  const { browser, page } = await launch({ height: TALL_VIEWPORT });
  try {
    const listRequests = [];
    page.on('request', (r) => { if (/\/api\/v1\/workflow-runs\/distinct-workflows\?/.test(r.url())) listRequests.push(decodeURIComponent(r.url())); });
    await page.goto(WORKBENCH_URL + '/', { waitUntil: 'networkidle2', timeout: 120000 });
    await showRunsPanel(page);
    await setPageSize(page, 10);
    await showOnlyRunsSince(page, startedAt);
    const windowRequest = listRequests[listRequests.length - 1];
    const apiPage = async (request, n) => (await (await fetch(encodeURI(request.replace(/([?&])page=\d+/, `$1page=${n}`)))).json());
    const firstApiPage = await apiPage(windowRequest, 0);
    const expectedPages = firstApiPage.page.totalPages;
    const pageParams = () => listRequests.slice(listRequests.indexOf(windowRequest) + 1).map((u) => Number(/[?&]page=(\d+)/.exec(u)?.[1]));
    const loadMoreShown = async () => (await nodeIds(page)).some((id) => id?.startsWith('load-more:workflow-runs-root'));
    const ownShown = async () => new Set((await nodeIds(page)).filter(ownWorkflow));
    const subShown = async (sub) => (await nodeIds(page)).filter((id) => id?.startsWith(`workflow:/${own}/${sub}/`)).length;
    record('AC-5', 'workflows: the time window holds at least 3 pages of workflows at page size 10', expectedPages >= 3, `totalPages ${expectedPages}`);
    // The split is a property of the sorted data: which pages hold the URIs of folder sub-a, read from the API itself.
    const pagesOfSubA = new Set();
    for (let n = 0; n < expectedPages; n++) for (const uri of (await apiPage(windowRequest, n)).content) if (uri.startsWith(`/${own}/sub-a/`)) pagesOfSubA.add(n);
    record('AC-5', 'workflows: the sorted pages split the folder sub-a (11 workflows) across at least two pages', pagesOfSubA.size >= 2, JSON.stringify([...pagesOfSubA]));

    await expandFolders(page);
    const first = await ownShown();
    record('AC-5', 'workflows: the first page shows the top-level "Load more..." and not every workflow', (await loadMoreShown()) && first.size < total, JSON.stringify({ shown: first.size }));
    await shot(page, 'schedule-groups-workflows-page0');

    // Other workflows of the time window (earlier scenarios, earlier runs of this suite in the same minute) share the pages, so a
    // click does not necessarily add one of this run's workflows; the requests, the final list and the link are what is asserted.
    const grew = [];
    const problems = [];
    const openChecked = []; // [page, folder ids that were open before that click]
    while (await loadMoreShown() && pageParams().length < expectedPages - 1) {
      const sent = pageParams().length;
      const opened = (await treeNodes(page)).filter((n) => n.state === 'expanded' && isOwnFolder(n.id)).map((n) => n.id);
      openChecked.push([sent + 1, opened]);
      await clickRow(page, 'Load more...');
      await waitFor(() => pageParams().length > sent, 10000, 300);
      await sleep(1500);
      // A folder that was open stays open without a click (carried over by its id). A parent folder that a later page adds is new and starts
      // collapsed, so only the new folders are opened here (never the ones that were open), and then every old one must be there and open.
      await expandFolders(page, { skip: new Set(opened) });
      const afterRebuild = await treeNodes(page);
      for (const id of opened) { const row = afterRebuild.find((n) => n.id === id); if (!row || row.state !== 'expanded') problems.push(`${id} is ${row ? row.state : 'gone'} after page ${sent + 1}`); }
      const all = await treeNodes(page);
      const ids = all.map((n) => n.id);
      const folderRows = ids.filter((id) => /^folder:/.test(id));
      const duplicates = ids.filter((id, i) => ids.indexOf(id) !== i);
      if (duplicates.length) problems.push(`duplicate ids after page ${sent + 1}: ${JSON.stringify(duplicates)}`);
      if (new Set(folderRows).size !== folderRows.length) problems.push(`a folder path shows twice after page ${sent + 1}`);
      grew.push({ afterRequest: pageParams().length, shown: (await ownShown()).size, sizeA: await subShown('sub-a'), sizeB: await subShown('sub-b') });
      await shot(page, `schedule-groups-workflows-page${pageParams().length}`);
    }
    const final = await ownShown();
    const wanted = Array.from({ length: expectedPages - 1 }, (_, n) => n + 1);
    record('AC-5', 'workflows: each "Load more..." requests the next page (page=1, page=2, ... once each, never page 1 again)', pageParams().join() === wanted.join(), JSON.stringify({ requested: pageParams(), expected: wanted }));
    record('AC-5', 'workflows: the appended pages show up in the tree (the list only grows)', grew.length === expectedPages - 1 && grew.every((g, i) => g.shown >= (i ? grew[i - 1].shown : first.size)) && grew[grew.length - 1].shown > first.size, JSON.stringify({ firstPage: first.size, afterEachClick: grew }));
    record('AC-5', 'workflows: after the last page all 21 workflows are listed and the "Load more..." link is gone', final.size === total && uris.every((u) => final.has(`workflow:${u}`)) && !(await loadMoreShown()), JSON.stringify({ shown: final.size }));
    record('AC-5', 'workflows: after every "Load more..." each folder is one row, no node id (folder, workflow) appears twice, and a folder that was open is still open', problems.length === 0, JSON.stringify({ problems, openBeforeEachClick: openChecked }));
    record('AC-5', 'workflows: the split folder sub-a shows all its 11 workflows (and sub-b its 10), each under exactly one folder row', await subShown('sub-a') === 11 && await subShown('sub-b') === 10
      && (await nodeIds(page)).filter((id) => id === `folder:${own}/sub-a`).length === 1 && (await nodeIds(page)).filter((id) => id === `folder:${own}/sub-b`).length === 1, JSON.stringify({ sizeA: await subShown('sub-a'), sizeB: await subShown('sub-b') }));
    await shot(page, 'schedule-groups-workflows-all');
    // A workflow that came with the last page works like any other: its group and run load from the rebuilt tree.
    const late = uris[total - 1];
    await clickNode(page, `workflow:${late}`);
    const group = await waitFor(async () => (await nodeIds(page)).find((id) => id?.startsWith(`schedule:${late}:`)), 20000, 500);
    if (group) await clickNode(page, group);
    const lateRun = !!group && !!(await waitFor(async () => (await nodeIds(page)).includes(`run:${runIds[total - 1]}`), 20000, 500));
    record('AC-5', 'workflows: a workflow from the last page opens its group and its run in the rebuilt tree', lateRun, JSON.stringify({ group }));
    await shot(page, 'schedule-groups-workflows-late-run');

    // Refresh and a page-size change reload the list from page 0: afterwards the tree holds exactly the workflows of that first page.
    const workflowRowIds = async () => new Set((await nodeIds(page)).filter((id) => /^workflow:/.test(id)));
    const expectedFrom = async (request) => new Set((await apiPage(request, 0)).content.map((u) => `workflow:${u}`));
    const sameSet = (a, b) => a.size === b.size && [...a].every((x) => b.has(x));
    const mark = listRequests.length;
    const refreshAt = await waitFor(() => page.evaluate(() => {
      const r = document.querySelector('.workflow-runs-toolbar button[aria-label="Refresh"]')?.getBoundingClientRect(); // absent while the toolbar shows its spinner
      return r && r.width > 0 ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
    }), 15000, 300);
    if (!refreshAt) { await shot(page, 'schedule-groups-workflows-no-refresh'); throw new Error('the Runs toolbar has no visible Refresh button'); }
    await page.mouse.click(refreshAt.x, refreshAt.y);
    await waitFor(() => listRequests.length > mark, 15000, 300);
    await sleep(2500);
    const refreshRequests = listRequests.slice(mark);
    await expandFolders(page, { onlyOwn: false });
    const afterRefresh = await workflowRowIds();
    const expectedRefresh = await expectedFrom(refreshRequests[refreshRequests.length - 1]);
    record('AC-5', 'workflows: Refresh reloads from page 0 only (one request, page=0) and the tree holds exactly the workflows of that page, no row of the later pages', refreshRequests.length === 1 && /[?&]page=0(&|$)/.test(refreshRequests[0]) && sameSet(afterRefresh, expectedRefresh), JSON.stringify({ requests: refreshRequests.map((u) => /[?&]page=\d+/.exec(u)?.[0]), shown: afterRefresh.size, expected: expectedRefresh.size, stale: [...afterRefresh].filter((x) => !expectedRefresh.has(x)).slice(0, 5) }));
    const markMore = listRequests.length;
    await clickRow(page, 'Load more...');
    await waitFor(() => listRequests.length > markMore, 10000, 300);
    record('AC-5', 'workflows: after Refresh the next "Load more..." asks for page 1 (not for the page after the one loaded before)', /[?&]page=1(&|$)/.test(listRequests[markMore] ?? ''), JSON.stringify(listRequests.slice(markMore).map((u) => /[?&]page=\d+/.exec(u)?.[0])));
    await shot(page, 'schedule-groups-workflows-refreshed');

    const markSize = listRequests.length;
    await setPageSize(page, 20);
    await waitFor(() => listRequests.length > markSize, 15000, 300);
    await sleep(1500);
    const sizeRequests = listRequests.slice(markSize);
    await expandFolders(page, { onlyOwn: false });
    const afterSize = await workflowRowIds();
    const expectedSize = await expectedFrom(sizeRequests[sizeRequests.length - 1]);
    record('AC-5', 'workflows: a page-size change (20) reloads from page 0 at the new size and the tree holds exactly that page\'s workflows, nothing left of the 10-per-page rows',
      /[?&]page=0(&|$)/.test(sizeRequests[sizeRequests.length - 1] ?? '') && /[?&]size=20(&|$)/.test(sizeRequests[sizeRequests.length - 1] ?? '') && sameSet(afterSize, expectedSize), JSON.stringify({ requests: sizeRequests.map((u) => /[?&]page=\d+&size=\d+/.exec(u)?.[0]), shown: afterSize.size, expected: expectedSize.size, stale: [...afterSize].filter((x) => !expectedSize.has(x)).slice(0, 5) }));
    await shot(page, 'schedule-groups-workflows-size20');
  } finally { await browser.close(); }
}

/**
 * The Runs tree rows on screen with the tree node's own id (`folder:<full path from the root>`, `workflow:<uri>`, `run:<workflowId>`, ...;
 * Theia puts it in `data-node-id` on the expansion toggle and in `id` on the caption), so that two rows with the same caption (the same
 * folder name under two parents) can be told apart.
 */
const treeNodes = (page) => page.evaluate(() => [...document.querySelectorAll('.theia-TreeNode')].filter((e) => e.getBoundingClientRect().width > 0).map((e) => ({
  id: e.querySelector('[data-node-id]')?.getAttribute('data-node-id') ?? e.querySelector('.theia-TreeNodeSegmentGrow')?.id ?? null, text: e.innerText.replace(/\s+/g, ' ').trim(),
  state: e.querySelector('.theia-ExpansionToggle') ? (e.querySelector('.theia-ExpansionToggle.theia-mod-collapsed') ? 'collapsed' : 'expanded') : 'leaf',
})));
const nodeIds = async (page) => (await treeNodes(page)).map((n) => n.id);

/**
 * Click the row with this node id: expand it when it is collapsed (a folder row is only clicked while it is collapsed because a second
 * click would fold it again), select it when it is a leaf; with `double`, open it. Returns false when there is no such row.
 */
async function clickNode(page, id, { double = false, onlyIfCollapsed = true } = {}) {
  const at = await page.evaluate(async (wanted, skipExpanded) => {
    const row = [...document.querySelectorAll('.theia-TreeNode')].find((e) => e.getBoundingClientRect().width > 0
      && (e.querySelector('[data-node-id]')?.getAttribute('data-node-id') ?? e.querySelector('.theia-TreeNodeSegmentGrow')?.id) === wanted);
    if (!row) return null;
    if (skipExpanded && row.querySelector('.theia-ExpansionToggle:not(.theia-mod-collapsed)')) return { skip: true };
    row.scrollIntoView({ block: 'center' });
    await new Promise((r) => setTimeout(r, 300));
    const r = row.getBoundingClientRect();
    return { x: r.x + 60, y: r.y + r.height / 2 };
  }, id, onlyIfCollapsed);
  if (!at) return false;
  if (at.skip) return true;
  await page.mouse.click(at.x, at.y, double ? { count: 2 } : {});
  await sleep(1500);
  return true;
}

/** Expand the nodes `ids` in order (each must be on screen once the one before it is open); throws with the rows when one is missing. */
async function expandNodes(page, ids) {
  for (const id of ids) {
    if (!(await waitFor(async () => (await nodeIds(page)).includes(id), 20000, 500))) throw new Error(`Workflow Runs tree has no row ${id}: ${JSON.stringify(await treeNodes(page))}`);
    await clickNode(page, id);
  }
}

/** Ids and labels of the open workflow-editor tabs (the tab id embeds the widget id, which embeds the requested file URI). */
const editorTabs = (page) => page.evaluate(() => [...document.querySelectorAll('.lm-TabBar-tab')]
  .filter((e) => /^shell-tab-continuum-workflow-editor/.test(e.id))
  .map((e) => ({ id: e.id, label: e.querySelector('.lm-TabBar-tabLabel')?.innerText.trim() ?? '' })));

/**
 * Right-click the workflow row `caption` in the Runs tree and run its context-menu command "Open in Editor" (selects the node, which
 * the command needs). The workflow's file is not in the workspace, so what was REQUESTED is read from what the workbench shows: the
 * new editor tab's id (the widget id embeds the file URI the command built) and the file system's "no such file" page error, which
 * names the path it was asked to read. Returns the new tabs and the "no such file" messages that came with them.
 */
async function openFromTree(page, caption, pageErrors) {
  const before = new Set((await editorTabs(page)).map((t) => t.id));
  const errorsFrom = pageErrors.length;
  await rightClickRow(page, caption);
  await clickText(page, '.lm-Menu-item, .p-Menu-item', /^Open in Editor$/);
  const newTabs = await waitFor(async () => { const t = (await editorTabs(page)).filter((x) => !before.has(x.id)); return t.length && t; }, 20000, 500) || [];
  await waitFor(() => pageErrors.length > errorsFrom, 10000, 300); // the read of the missing file fails a moment after the tab opens
  return { newTabs, fileErrors: pageErrors.slice(errorsFrom) };
}

async function scenarioUriColon() {
  const folder = 'a:b';
  const workflow = `${folder}/${runId}/colon.cwf`;
  // Two top-level folders ("a:b" and "systest") each hold a nested folder with the SAME name `<runId>` plus a second folder, so neither top-level
  // folder is collapsed into its child and both `<runId>` folders hold two workflows: the layout that gave both nested folders the id
  // `folder:<runId>` (no parent path), which made the tree show one of them empty and lose a row. Every folder id must carry its full path.
  const control = `/systest/${runId}/colon-control.cwf`;
  const others = [`${folder}/${runId}/colon-two.cwf`, `${folder}/other-${runId}/side-colon.cwf`, `/systest/${runId}/control-two.cwf`, `/systest/other-${runId}/side-control.cwf`];
  const startedAt = Date.now();
  const workflowId = await startRun(workflow);
  const run = await waitRunEnded(workflowId);
  const controlId = await startRun(control); // a normal name, for the positive control of the Open in Editor command
  const otherIds = await Promise.all(others.map((w) => startRun(w)));
  await Promise.all([controlId, ...otherIds].map((id) => waitRunEnded(id)));
  record('Tree', 'uri-colon: the platform accepts the colon name and keeps it unchanged as the run\'s workflow URI', run.workflowUri === workflow && run.status === 'FINISHED', JSON.stringify({ workflowUri: run.workflowUri, status: run.status }));
  // Open in Editor on these workflows opens an editor for a file that is not in the workspace: the file system's "no such file" page
  // error for exactly these two files is provoked on purpose; any other error still fails the scenario.
  const missingFile = /^pageerror EntryNotFound \(FileSystemError\): Error: ENOENT: no such file or directory, open '[^']*\/colon(-control)?\.cwf'/;
  const { browser, page } = await launch({ height: TALL_VIEWPORT, allow: [missingFile] });
  try {
    const runRequests = [];
    page.on('response', (r) => { if (r.url().includes(`/workflow-runs/${workflowId}`)) runRequests.push(r.status()); });
    const pageErrors = [];
    page.on('pageerror', (e) => { if (/ENOENT/.test(e.message)) pageErrors.push(e.message.split('\n')[0]); });
    await page.goto(WORKBENCH_URL + '/', { waitUntil: 'networkidle2', timeout: 120000 });
    await showRunsPanel(page);
    await showOnlyRunsSince(page, startedAt);
    const top = await waitFor(async () => { const r = await treeNodes(page); return r.some((n) => n.id === 'folder:systest') && r.some((n) => n.id === `folder:${folder}`) && r; }, 30000) || await treeNodes(page);
    const stray = ['a', 'a:', 'b', 'a/b', `a/b/${runId}`, 'a:/b'].filter((caption) => top.some((n) => n.text === caption));
    record('Tree', `uri-colon: the top level shows the folder "${folder}" whole (id folder:${folder}) next to "systest", with no "a" or "a:" scheme row`,
      top.some((n) => n.id === `folder:${folder}` && n.text === folder) && top.some((n) => n.id === 'folder:systest' && n.text === 'systest') && stray.length === 0, JSON.stringify({ rows: top, stray }));
    await shot(page, 'schedule-groups-uri-colon-top');

    // Both top-level folders hold a nested folder named <runId> (and a second folder): open everything and check that BOTH branches show
    // their folders, workflows and runs (before the fix both nested folders shared the id folder:<runId>, so one of them stayed empty).
    const colonBranch = [`folder:${folder}/${runId}`, `folder:${folder}/other-${runId}`];
    const controlBranch = [`folder:systest/${runId}`, `folder:systest/other-${runId}`];
    await expandNodes(page, [`folder:${folder}`, 'folder:systest', ...colonBranch, ...controlBranch]);
    const folders = await treeNodes(page);
    const wantedFolders = [`folder:${folder}`, 'folder:systest', ...colonBranch, ...controlBranch];
    const ids = folders.map((n) => n.id);
    record('Tree', 'uri-colon: two top-level folders each show a nested folder named <runId> and an "other-<runId>" folder, every folder id carrying its full path and no id shown twice',
      wantedFolders.every((id) => ids.includes(id)) && new Set(ids).size === ids.length && folders.filter((n) => n.text === runId).length === 2, JSON.stringify(folders));
    const uriOf = { colon: workflow, 'colon-two': others[0], 'side-colon': others[1], 'colon-control': control, 'control-two': others[2], 'side-control': others[3] };
    const workflowIds = Object.fromEntries(Object.entries(uriOf).map(([label, uri]) => [label, `workflow:${uri}`]));
    await shot(page, 'schedule-groups-uri-colon-folders');
    const shown = await treeNodes(page);
    const notYet = Object.entries(workflowIds).filter(([, id]) => !shown.some((n) => n.id === id));
    record('Tree', 'uri-colon: both <runId> branches show their workflows ("a:b/<runId>": colon, colon-two, side-colon; "systest/<runId>": colon-control, control-two, side-control), none missing or empty',
      notYet.length === 0 && shown.filter((n) => n.state === 'collapsed' && wantedFolders.includes(n.id)).length === 0, JSON.stringify({ missing: notYet.map(([label]) => label), rows: shown }));

    // Expand each of the two workflows that are opened below: workflow, then its group, then the run row (run:<workflowId>).
    const showRun = async (label, id) => {
      await clickNode(page, workflowIds[label]);
      const group = await waitFor(async () => (await nodeIds(page)).find((x) => x?.startsWith(`schedule:${uriOf[label]}:`)), 20000, 500);
      if (!group) throw new Error(`workflow "${label}" has no group row: ${JSON.stringify(await treeNodes(page))}`);
      if (!(await treeNodes(page)).some((n) => n.id === group && n.text === MANUAL_GROUP_LABEL)) throw new Error(`workflow "${label}" has no group "${MANUAL_GROUP_LABEL}": ${JSON.stringify(await treeNodes(page))}`);
      await clickNode(page, group);
      return !!(await waitFor(async () => (await nodeIds(page)).includes(`run:${id}`), 20000, 500));
    };
    const colonRun = await showRun('colon', workflowId);
    const controlRun = await showRun('colon-control', controlId);
    record('Tree', 'uri-colon: each workflow\'s group holds its run, in both branches at once (run rows run:<workflowId> for "a:b/<runId>/colon" and "systest/<runId>/colon-control")', colonRun && controlRun, JSON.stringify(await treeNodes(page)));
    await shot(page, 'schedule-groups-uri-colon-expanded');
    if (!colonRun) return;

    await clickNode(page, `run:${workflowId}`, { double: true, onlyIfCollapsed: false });
    const viewer = await waitFor(() => page.evaluate(() => {
      const nodes = [...document.querySelectorAll('.react-flow__node')].filter((e) => e.getBoundingClientRect().width > 0);
      return nodes.length > 0 && nodes.some((n) => /Success/.test(n.innerText)) ? nodes.length : 0;
    }), 60000, 500);
    record('Tree', 'uri-colon: double-clicking the run opens the viewer with the finished nodes, and the run record was read for this run (200)', viewer > 0 && runRequests.includes(200), JSON.stringify({ canvasNodes: viewer, runRequestStatuses: runRequests }));
    await shot(page, 'schedule-groups-uri-colon-viewer');

    // Open in Editor on the colon workflow: the command builds the file URI from the workflow name. The file is not in the workspace.
    // The old code parsed the name as a URL and requested file:///b/<runId>/colon.cwf (scheme "a:" dropped); the fix requests file:///a%3Ab/...
    const opened = await openFromTree(page, 'colon', pageErrors);
    const tabIds = opened.newTabs.map((t) => t.id);
    const wanted = new RegExp(`^shell-tab-continuum-workflow-editor:\\S*file:///a(%3A|:)b/${runId}/colon\\.cwf$`, 'i');
    record('Tree', 'uri-colon: "Open in Editor" on the colon workflow opens an editor for file:///a%3Ab/<runId>/colon.cwf (the "a:b" folder under the root), not file:///b/...',
      opened.newTabs.length === 1 && wanted.test(tabIds[0]) && !tabIds.some((id) => /file:\/\/\/b\//.test(id)), JSON.stringify(opened.newTabs));
    record('Tree', 'uri-colon: the file system was asked for the path "a:b/<runId>/colon.cwf", never "b/<runId>/colon.cwf" without the folder',
      opened.fileErrors.length > 0 && opened.fileErrors.every((m) => m.includes(`a:b/${runId}/colon.cwf`) && !new RegExp(`open '/?b/${runId}`).test(m)), JSON.stringify(opened.fileErrors));
    await shot(page, 'schedule-groups-uri-colon-open');

    // Positive control: a normal name resolves the way it always did (file:///systest/<runId>/colon-control.cwf). Its row is already in the
    // tree (the systest/<runId> branch was opened above next to the colon branch).
    if (!(await nodeIds(page)).includes(workflowIds['colon-control'])) { await shot(page, 'schedule-groups-uri-colon-control-missing'); throw new Error(`Workflow Runs tree has no row ${workflowIds['colon-control']}: ${JSON.stringify(await treeNodes(page))}`); }
    const controlOpened = await openFromTree(page, 'colon-control', pageErrors);
    const controlIds = controlOpened.newTabs.map((t) => t.id);
    record('Tree', 'uri-colon: control: "Open in Editor" on a normally named workflow opens an editor for file:///systest/<runId>/colon-control.cwf as before',
      controlOpened.newTabs.length === 1 && new RegExp(`^shell-tab-continuum-workflow-editor:\\S*file:///systest/${runId}/colon-control\\.cwf$`).test(controlIds[0]), JSON.stringify(controlOpened.newTabs));
    record('Tree', 'uri-colon: control: the file system was asked for "systest/<runId>/colon-control.cwf"',
      controlOpened.fileErrors.length > 0 && controlOpened.fileErrors.every((m) => m.includes(`systest/${runId}/colon-control.cwf`)), JSON.stringify(controlOpened.fileErrors));
    await shot(page, 'schedule-groups-uri-colon-open-control');
  } finally { await browser.close(); }
}

await runScenarios('schedule-groups', [
  { name: 'create', run: scenarioCreate },
  { name: 'manage', run: scenarioManage },
  { name: 'groups', run: scenarioGroups },
  { name: 'paging', run: scenarioPaging },
  { name: 'workflows', run: scenarioWorkflowPaging },
  { name: 'uri-colon', run: scenarioUriColon },
]);
finishSuite('schedule-groups');
