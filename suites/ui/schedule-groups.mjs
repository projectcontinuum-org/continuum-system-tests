// Browser scenarios: a schedule is stored under its own label and the workflow's real path, and the workbench finds a
// workflow's schedules and groups its runs by the fields the API returns (no name encoded into the workflow path).
//
// Run (compose workbench built WITH these changes serving; stack from `make up`; see the README, "Browser (UI) suites"):
//   node suites/ui/schedule-groups.mjs            # or ONLY=<comma list of create,manage,groups,paging,workflows>; an unknown name exits 1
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
//   workflows  25 workflows at page size 10: the top-level "Load more..." appends page 1, then page 2, until all 25 are listed.
import fs from 'node:fs';
import path from 'node:path';
import { WORKBENCH_URL, MANUAL_GROUP_LABEL, launch, record, shot, sleep, makeWorkspace, removeWorkspace, workbenchPath, openWorkflow,
  runScenarios, finishSuite, waitFor, visibleRows, clickRow, RUN_ROW, showRunsPanel, expandRunFolder } from './lib.mjs';
import { startRun, listSchedules, scheduleFixtures, workflowModel, api } from './platform-api.mjs';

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
 * Captions of the collapsed rows on screen that are folders on the way to this run's workflows. Other workflows of the time
 * window (workflow rows are expandable too) are left collapsed so that no group "Load more..." row gets on screen.
 */
const collapsedFolders = (page) => page.evaluate((own) => [...document.querySelectorAll('.theia-TreeNode')]
  .filter((e) => e.getBoundingClientRect().width > 0 && e.querySelector('.theia-ExpansionToggle.theia-mod-collapsed'))
  .map((e) => e.innerText.replace(/\s+/g, ' ').trim())
  .filter((caption) => own.includes(caption)), ['systest', runId, `systest/${runId}`]);

/**
 * The workflow list itself pages at the toolbar's page size: 21 workflows (plus whatever else ran in the time window) at page
 * size 10 are at least three pages, and each click on the top-level "Load more..." must append the next page (page=1, page=2, ...,
 * never the same page twice) until every workflow is listed and the link is gone. The page-by-page folder trees are merged, so
 * folders are expanded before the workflows are counted.
 */
async function scenarioWorkflowPaging() {
  const startedAt = Date.now();
  const total = 21;
  const names = Array.from({ length: total }, (_, n) => `wf-${String(n).padStart(2, '0')}`);
  await Promise.all(names.map((name) => startRun(apiPath(name))));
  const { browser, page } = await launch({ height: TALL_VIEWPORT });
  try {
    const listRequests = [];
    page.on('request', (r) => { if (/\/api\/v1\/workflow-runs\/distinct-workflows\?/.test(r.url())) listRequests.push(decodeURIComponent(r.url())); });
    await page.goto(WORKBENCH_URL + '/', { waitUntil: 'networkidle2', timeout: 120000 });
    await showRunsPanel(page);
    await setPageSize(page, 10);
    await showOnlyRunsSince(page, startedAt);
    const windowRequest = listRequests[listRequests.length - 1];
    const expectedPages = (await (await fetch(encodeURI(windowRequest))).json()).page.totalPages;
    const pageParams = () => listRequests.slice(listRequests.indexOf(windowRequest) + 1).map((u) => Number(/[?&]page=(\d+)/.exec(u)?.[1]));
    const loadMoreShown = async () => (await visibleRows(page)).includes('Load more...');
    const shownWorkflows = async () => {
      for (let i = 0; i < 10; i++) { const folders = await collapsedFolders(page); if (!folders.length) break; await clickRow(page, folders[0]); }
      return new Set((await visibleRows(page)).filter((r) => /^wf-\d\d$/.test(r)));
    };
    record('AC-5', 'workflows: the time window holds at least 3 pages of workflows at page size 10', expectedPages >= 3, `totalPages ${expectedPages}`);
    const first = await shownWorkflows();
    record('AC-5', 'workflows: the first page shows the top-level "Load more..." and not every workflow', (await loadMoreShown()) && first.size < total, JSON.stringify({ shown: first.size }));
    await shot(page, 'schedule-groups-workflows-page0');

    // Other workflows of the time window (earlier scenarios, earlier runs of this suite in the same minute) share the pages, so a
    // click does not necessarily add one of this run's workflows; the requests, the final list and the link are what is asserted.
    const grew = [];
    while (await loadMoreShown() && pageParams().length < expectedPages - 1) {
      const sent = pageParams().length;
      await clickRow(page, 'Load more...');
      await waitFor(() => pageParams().length > sent, 10000, 300);
      await sleep(1500);
      grew.push({ afterRequest: pageParams().length, shown: (await shownWorkflows()).size });
      await shot(page, `schedule-groups-workflows-page${pageParams().length}`);
    }
    const final = await shownWorkflows();
    const wanted = Array.from({ length: expectedPages - 1 }, (_, n) => n + 1);
    record('AC-5', 'workflows: each "Load more..." requests the next page (page=1, page=2, ... once each, never page 1 again)', pageParams().join() === wanted.join(), JSON.stringify({ requested: pageParams(), expected: wanted }));
    record('AC-5', 'workflows: the appended pages show up in the tree (the list only grows)', grew.length === expectedPages - 1 && grew.every((g, i) => g.shown >= (i ? grew[i - 1].shown : first.size)) && grew[grew.length - 1].shown > first.size, JSON.stringify({ firstPage: first.size, afterEachClick: grew }));
    record('AC-5', 'workflows: after the last page all 21 workflows are listed and the "Load more..." link is gone', final.size === total && names.every((n) => final.has(n)) && !(await loadMoreShown()), JSON.stringify({ shown: final.size }));
  } finally { await browser.close(); }
}

await runScenarios('schedule-groups', [
  { name: 'create', run: scenarioCreate },
  { name: 'manage', run: scenarioManage },
  { name: 'groups', run: scenarioGroups },
  { name: 'paging', run: scenarioPaging },
  { name: 'workflows', run: scenarioWorkflowPaging },
]);
finishSuite('schedule-groups');
