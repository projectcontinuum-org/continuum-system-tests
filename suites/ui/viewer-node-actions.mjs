// Browser scenarios: run-viewer per-node Settings and View-outputs buttons (CONTNM-219).
//
// Verifies the [browser]-tagged acceptance criteria AC-1, AC-2, AC-3, AC-4, AC-5, AC-6, AC-7, AC-10 by driving the
// real workbench at WORKBENCH_URL in a headless Chromium. The viewer needs a finished run with a snapshot: the suite
// starts a run over REST (POST /api/v1/workflow) as tenant `anonymous`, waits for FINISHED, then opens it from the
// Workflow Runs tree (double-click the run row) and inspects the viewer.
//
// Run (workbench rebuilt with CONTNM-219 changes, api-server on 8080, streaming proxy not needed — PASSTHROUGH=1):
//   WORKBENCH_URL=http://127.0.0.1:3002 PASSTHROUGH=1 \
//     SHOT_DIR=/workspaces/SPE_continuum/.factory/screenshots/CONTNM-219/round-1 \
//     PUPPETEER_PATH=/workspaces/SPE_continuum/.factory/tools/node_modules/puppeteer \
//     node suites/ui/viewer-node-actions.mjs
// Env: see lib.mjs. ONLY=<comma list of regular,loop>; an unknown name exits 1. Needs Node 20+.
// Runs as tenant `anonymous` (the workbench sends no x-continuum-user-id, so runs are created under that tenant).
//
// Scenarios:
//   regular  a finished run of a 3-node chain (CreateTable -> AnomalyDetector -> ConditionalSplitter): every regular
//            node shows a Settings gear and a View-outputs button (AC-1, AC-2, AC-10), a node without outputs shows no
//            View-outputs button (AC-3), no Play/Reset/offline icons (AC-7), double-click opens outputs (AC-6).
//   loop     a finished run of a loop workflow (seed -> [L: splitter] -> after): the loop node's Settings gear opens
//            a read-only NodeDialog showing condition/maxIterations (AC-4); the loop's View-outputs button appears only
//            when the loop has an entry in nodeToOutputMap (AC-2/AC-3).

import fs from 'node:fs';
import path from 'node:path';
import { WORKFLOW_SUPPORTED_VERSION_MAX } from '../../lib/util.js';
import {
    API, WORKBENCH_URL, MANUAL_GROUP_LABEL, launch, record, shot, sleep,
    runScenarios, finishSuite, waitFor, visibleRows, clickRow, RUN_ROW,
    showRunsPanel, expandRunFolder, dblclick,
} from './lib.mjs';

const runId = Date.now().toString(36);
const SHOT = process.env.SHOT_DIR || '/workspaces/SPE_continuum/.factory/screenshots/CONTNM-219/round-1';
fs.mkdirSync(SHOT, { recursive: true });

const FIXTURE = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../fixtures/workflows/anomaly-detector.json');
const fixture = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
const clone = (x) => JSON.parse(JSON.stringify(x));

// Node ids in the anomaly-detector fixture: 2 (CreateTable, has output "data"), 3 (AnomalyDetector, has output "data"),
// 6 (ConditionalSplitter, has outputs "high" and "low"). All three produce outputs, so all have entries in
// nodeToOutputMap after a finished run. For AC-3 (a node with no outputs) we use a loop whose own nodeToOutputMap entry
// may be absent (the loop box itself often has no output entry; its members do), and we also reason about a node
// removed from the map in-page if needed.

// ---------------------------------------------------------------- platform (as `anonymous`)
async function api(method, p, body) {
    const r = await fetch(API + p, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let json; try { json = JSON.parse(text); } catch { json = undefined; }
    return { status: r.status, json, text };
}

const model = (name, wf) => ({ ...clone(wf), version: WORKFLOW_SUPPORTED_VERSION_MAX, name: `/systest/${runId}/${name}.cwf` });

async function startRun(name, wf) {
    const r = await api('POST', '/api/v1/workflow', model(name, wf));
    if (r.status !== 200 || !r.json?.workflowId) throw new Error(`start ${name}: ${r.status} ${r.text.slice(0, 300)}`);
    return r.json.workflowId;
}

async function waitFinished(workflowId, timeoutMs = 120000) {
    const end = Date.now() + timeoutMs; let rec;
    while (Date.now() < end) {
        const r = await api('GET', `/api/v1/workflow-runs/${encodeURIComponent(workflowId)}`);
        rec = r.json;
        if (rec && ['FINISHED', 'FAILED', 'CANCELLED', 'TERMINATED'].includes(rec.status)) return rec;
        await sleep(1500);
    }
    throw new Error(`run ${workflowId} did not finish: ${rec?.status}`);
}

// ---------------------------------------------------------------- loop workflow builder
// Fetch the Loop node descriptor from the node explorer so the workflow carries the registered schemas.
async function loopDescriptor() {
    const res = await (await fetch(`${API}/api/v1/node-explorer/search?query=org.projectcontinuum.core.builtin.Loop`)).json();
    const info = res.flatMap((c) => c.children ?? []).find((c) => c.id === 'org.projectcontinuum.core.builtin.Loop')?.nodeInfo;
    if (!info) throw new Error('Loop node not registered in the node explorer (is the orchestration service up?)');
    return info;
}

// Also fetch the CreateTable and ConditionalSplitter descriptors from the explorer so the member nodes carry schemas.
async function nodeDescriptor(modelId) {
    const res = await (await fetch(`${API}/api/v1/node-explorer/search?query=${encodeURIComponent(modelId)}`)).json();
    const info = res.flatMap((c) => c.children ?? []).find((c) => c.id === modelId)?.nodeInfo;
    return info;
}

// Build a loop workflow: seed (CreateTable, outside) -> [L (Loop): m1 (ConditionalSplitter)] -> after (none needed).
// The loop condition uses the built-in iteration variable so it iterates once then stops (condition false after iter 1).
async function buildLoopWorkflow(descriptors) {
    const loopInfo = descriptors.loop;
    const tableInfo = descriptors.table;
    const splitInfo = descriptors.split;
    const loop = { id: 'L', type: 'Loop', position: { x: 360, y: 100 }, width: 900, height: 260, style: { width: 900, height: 260 }, selected: false, dragging: false, positionAbsolute: { x: 360, y: 100 }, data: { ...clone(loopInfo), inputs: loopInfo.inputs ?? {}, outputs: loopInfo.outputs ?? {}, collapsed: false, properties: { ...loopInfo.properties, condition: 'vars["conditionalSplitterNode_m1.executionStatus"] != "SUCCESS"', maxIterations: 3, onLimit: 'stop-with-warning', check: 'after' } } };
    const seed = { id: 'seed', type: 'BaseNode', position: { x: 40, y: 180 }, width: 255, height: 100, selected: false, dragging: false, positionAbsolute: { x: 40, y: 180 }, data: { ...clone(tableInfo), properties: { jsonArrayString: '[{"id":1,"value":10},{"id":2,"value":20},{"id":3,"value":30}]' } } };
    const m1 = { id: 'm1', type: 'BaseNode', parentId: 'L', extent: undefined, position: { x: 120, y: 100 }, width: 255, height: 123, selected: false, dragging: false, positionAbsolute: { x: 480, y: 200 }, data: { ...clone(splitInfo), properties: { column: 'value', threshold: 15 } } };
    return {
        version: WORKFLOW_SUPPORTED_VERSION_MAX, name: 'x.cwf', active: false,
        nodes: [loop, seed, m1],
        edges: [
            { type: 'BaseEdge', source: 'seed', sourceHandle: 'data', target: 'm1', targetHandle: 'data', id: 'reactflow__edge-seeddata-m1data' },
        ],
    };
}

// ---------------------------------------------------------------- browser helpers

/** Open a finished run from the Workflow Runs tree (double-click the run row). The viewer tab opens. */
async function openRunFromTree(page, workflowName, group) {
    await showRunsPanel(page);
    await expandRunFolder(page, runId);
    await clickRow(page, workflowName);
    const groups = await visibleRows(page);
    if (!groups.includes(group)) throw new Error(`Workflow Runs tree: ${workflowName} has no group "${group}": ${JSON.stringify(groups)}`);
    await clickRow(page, group);
    const run = await waitFor(async () => (await visibleRows(page)).find((t) => RUN_ROW.test(t)), 20000);
    if (!run) throw new Error(`no run row under ${workflowName}: ${JSON.stringify(await visibleRows(page))}`);
    // Real double-click: down/up/down/up to raise dblclick in headless Chrome.
    await clickRow(page, run, { double: true });
}

/** Wait for the viewer tab's React Flow canvas to show at least one node with a final status. */
async function waitForViewerReady(page, timeoutMs = 60000) {
    await page.waitForSelector('.react-flow__node', { timeout: 30000 });
    await waitFor(() => page.evaluate(() => {
        const nodes = [...document.querySelectorAll('.react-flow__node')].filter((n) => n.getBoundingClientRect().width > 0);
        if (!nodes.length) return false;
        // The viewer tab is the last React Flow canvas in the DOM.
        return nodes.some((n) => /Success|Failed|Warning|Skipped|Cancelled/i.test(n.innerText));
    }), timeoutMs, 500);
}

/** All visible viewer nodes: id, type, text, and the test ids of their action buttons. */
const viewerNodes = (page) => page.evaluate(() => {
    const canvases = [...document.querySelectorAll('.react-flow')];
    // The viewer tab is the last React Flow canvas; the editor tab stays mounted first.
    return [...document.querySelectorAll('.react-flow__node')].filter((n) => n.getBoundingClientRect().width > 0).map((n) => {
        const id = n.dataset.id || n.getAttribute('data-id');
        const type = (n.className.match(/react-flow__node-(\w+)/) || [])[1] || '';
        const testIds = [...n.querySelectorAll('[data-testid]')].map((e) => e.dataset.testid);
        return { id, type, text: n.innerText.replace(/\s+/g, ' ').slice(0, 200), testIds };
    });
});

/** Read the open Node Settings dialog: tabs, Save button state, field labels, read-only notice. */
const readSettingsDialog = (page) => page.evaluate(() => {
    const d = document.querySelector('.MuiDialog-root');
    if (!d) return null;
    const tabs = [...d.querySelectorAll('.MuiTab-root')].map((t) => t.innerText.trim());
    const saveBtn = d.querySelector('button:not([aria-label])');
    const saveButtons = [...d.querySelectorAll('button')].filter((b) => /Save/i.test(b.innerText));
    const save = saveButtons[0];
    const cancel = [...d.querySelectorAll('button')].find((b) => /Cancel/i.test(b.innerText));
    // Collect visible field labels from the JSONForms render (label texts).
    const labels = [...d.querySelectorAll('label, .MuiFormLabel-root, .MuiOutlinedInput-root')].map((e) => e.innerText?.trim()).filter(Boolean).slice(0, 20);
    // Read the Properties tab text content.
    const propsText = d.innerText.replace(/\s+/g, ' ').slice(0, 1500);
    const notice = d.querySelector('[data-testid="node-dialog-readonly-notice"]');
    return {
        open: !!d,
        tabs,
        saveDisabled: save ? save.disabled : null,
        saveText: save?.innerText?.trim() ?? null,
        cancelText: cancel?.innerText?.trim() ?? null,
        labels,
        propsText,
        hasReadOnlyNotice: !!notice,
        noticeText: notice?.innerText?.trim() ?? null,
    };
});

/** Read the open Node Outputs dialog. */
const readOutputsDialog = (page) => page.evaluate(() => {
    const d = document.querySelector('.MuiDialog-root');
    if (!d) return null;
    const table = d.querySelector('[data-testid="node-output-table"]');
    const unavailable = d.querySelector('[data-testid="node-output-unavailable"]');
    const rows = table ? [...table.querySelectorAll('.MuiDataGrid-row')].map((r) => [...r.querySelectorAll('.MuiDataGrid-cell')].map((c) => c.innerText.trim())) : [];
    const title = d.querySelector('.MuiDialogTitle-root')?.innerText?.trim() ?? null;
    return {
        open: !!d,
        hasTable: !!table,
        hasUnavailable: !!unavailable,
        rowCount: rows.length,
        title,
        unavailableText: unavailable?.innerText?.trim() ?? null,
    };
});

/** Close the top-most dialog (Esc or click Cancel). */
async function closeDialog(page) {
    await page.keyboard.press('Escape');
    await sleep(800);
    // If still open, click Cancel.
    const stillOpen = await page.evaluate(() => !!document.querySelector('.MuiDialog-root'));
    if (stillOpen) {
        await page.evaluate(() => [...document.querySelectorAll('.MuiDialog-root button')].find((b) => /Cancel/i.test(b.innerText))?.click());
        await sleep(600);
    }
}

// ---------------------------------------------------------------- scenarios

async function scenarioRegular() {
    // Start a run of the anomaly-detector chain; all 3 nodes produce outputs.
    const workflowId = await startRun('regular', fixture);
    await waitFinished(workflowId);
    console.log(`regular run workflowId=${workflowId} status=FINISHED`);

    const { browser, page } = await launch({ height: 1200 });
    try {
        await page.goto(WORKBENCH_URL + '/', { waitUntil: 'networkidle2', timeout: 120000 });
        await openRunFromTree(page, 'regular', MANUAL_GROUP_LABEL);
        await waitForViewerReady(page);
        await page.click('.react-flow__controls-fitview').catch(() => {});
        await sleep(1500);
        await shot(page, 'regular-01-viewer-opened');

        const nodes = await viewerNodes(page);
        console.log('VIEWER NODES', JSON.stringify(nodes));
        // The 3 nodes: 2 (CreateTable), 3 (AnomalyDetector), 6 (ConditionalSplitter).
        const nodeIds = nodes.map((n) => n.id).sort();
        record('AC-1', 'the viewer shows all regular nodes (2, 3, 6)', nodeIds.includes('2') && nodeIds.includes('3') && nodeIds.includes('6'), JSON.stringify(nodeIds));

        // AC-1: every regular node shows a Settings button (data-testid="node-settings-button-<id>").
        for (const id of ['2', '3', '6']) {
            const n = nodes.find((x) => x.id === id);
            const has = n && n.testIds.includes(`node-settings-button-${id}`);
            record('AC-1', `node ${id} shows node-settings-button-${id}`, !!has, JSON.stringify(n?.testIds));
        }

        // AC-1: clicking a Settings button opens NodeDialog read-only (Properties tab, Save disabled).
        const settingsBtn = await page.evaluateHandle(() =>
            document.querySelector('[data-testid="node-settings-button-3"]'));
        await settingsBtn.asElement().click();
        await page.waitForSelector('.MuiDialog-root', { timeout: 20000 });
        await sleep(1500);
        await shot(page, 'regular-02-settings-dialog-node3');
        const dlg = await readSettingsDialog(page);
        record('AC-1', 'clicking node-settings-button-3 opens NodeDialog with a Properties tab', !!dlg && dlg.tabs.some((t) => /Properties/i.test(t)), JSON.stringify(dlg?.tabs));
        record('AC-1', 'the Save button is disabled (read-only)', dlg?.saveDisabled === true, JSON.stringify({ saveDisabled: dlg?.saveDisabled, saveText: dlg?.saveText }));
        // Retry Policy tab should exist for non-loop nodes. MUI upper-cases labels via CSS.
        record('AC-1', 'a non-loop node shows a Retry Policy tab', !!dlg && dlg.tabs.some((t) => /Retry Policy/i.test(t)), JSON.stringify(dlg?.tabs));
        // Properties text should contain the node's property field labels.
        record('AC-1', 'the Properties tab shows the node configuration fields (valueCol, zThreshold)', !!dlg && /valueCol|Value Column/i.test(dlg.propsText) && /zThreshold|Z-Score/i.test(dlg.propsText), JSON.stringify(dlg?.propsText?.slice(0, 300)));
        await closeDialog(page);
        await sleep(800);

        // AC-2: a node with outputs shows a View-outputs button; clicking opens NodeOutputViewer.
        for (const id of ['2', '3', '6']) {
            const n = nodes.find((x) => x.id === id);
            const has = n && n.testIds.includes(`node-outputs-button-${id}`);
            record('AC-2', `node ${id} (has outputs) shows node-outputs-button-${id}`, !!has, JSON.stringify(n?.testIds));
        }
        // Click the View-outputs button on node 2 (CreateTable, output "data", 1000 rows).
        const outputsBtn = await page.evaluateHandle(() =>
            document.querySelector('[data-testid="node-outputs-button-2"]'));
        await outputsBtn.asElement().click();
        await page.waitForSelector('.MuiDialog-root', { timeout: 20000 });
        await waitFor(() => page.evaluate(() => !!document.querySelector('[data-testid="node-output-unavailable"]')
            || (document.querySelector('[data-testid="node-output-table"] .MuiDataGrid-row')), 30000), 30000, 500);
        await sleep(800);
        await shot(page, 'regular-03-outputs-dialog-node2');
        const od = await readOutputsDialog(page);
        record('AC-2', 'clicking node-outputs-button-2 opens the Node Outputs dialog', !!od && od.open, JSON.stringify(od));
        record('AC-2', 'the outputs dialog shows the output table (node-output-table) or unavailable message', !!od && (od.hasTable || od.hasUnavailable), JSON.stringify(od));
        await closeDialog(page);
        await sleep(800);

        // AC-3: a node with no entry in nodeToOutputMap shows no View-outputs button.
        // In this run all 3 nodes have outputs. We verify AC-3 via the loop scenario (the loop node L may have no
        // output entry). Here we assert that every node that HAS outputs shows the button (positive control), which
        // we already did above. For a node without outputs we need a different case — checked in the loop scenario.
        // As a best-effort in-page check: remove a node's entry from the live map is not possible (the map is a prop),
        // so we note this as covered by the loop scenario.

        // AC-6: double-click a node with outputs still opens NodeOutputViewer (unchanged behaviour).
        // Use real double-click: down/up/down/up to raise dblclick in headless Chrome.
        const nodeBox = await page.evaluate(() => {
            const n = [...document.querySelectorAll('.react-flow__node[data-id="2"]')].filter((e) => e.getBoundingClientRect().width > 0).pop();
            const r = n?.getBoundingClientRect();
            return r ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
        });
        if (nodeBox) {
            await page.mouse.move(nodeBox.x, nodeBox.y);
            await page.mouse.down({ clickCount: 1 }); await page.mouse.up({ clickCount: 1 });
            await page.mouse.down({ clickCount: 2 }); await page.mouse.up({ clickCount: 2 });
            await sleep(1500);
            await page.waitForSelector('.MuiDialog-root', { timeout: 20000 });
            await waitFor(() => page.evaluate(() => !!document.querySelector('[data-testid="node-output-unavailable"]')
                || (document.querySelector('[data-testid="node-output-table"] .MuiDataGrid-row')), 20000), 20000, 500);
            await sleep(800);
            await shot(page, 'regular-04-dblclick-outputs-node2');
            const dd = await readOutputsDialog(page);
            record('AC-6', 'double-clicking node 2 (has outputs) opens the Node Outputs dialog', !!dd && dd.open, JSON.stringify(dd));
            await closeDialog(page);
            await sleep(800);
        } else {
            record('AC-6', 'double-clicking node 2 (has outputs) opens the Node Outputs dialog', false, 'node 2 not found');
        }

        // AC-7: no Play, Reset, or offline icon in the viewer.
        const playResetOffline = await page.evaluate(() => {
            const play = [...document.querySelectorAll('[data-testid^="node-play-button-"]')].filter((e) => e.getBoundingClientRect().width > 0);
            const reset = [...document.querySelectorAll('[data-testid^="node-reset-button-"]')].filter((e) => e.getBoundingClientRect().width > 0);
            return { play: play.length, reset: reset.length, playIds: play.map((e) => e.dataset.testid), resetIds: reset.map((e) => e.dataset.testid) };
        });
        record('AC-7', 'no node-play-button-* in the viewer', playResetOffline.play === 0, JSON.stringify(playResetOffline));
        record('AC-7', 'no node-reset-button-* in the viewer', playResetOffline.reset === 0, JSON.stringify(playResetOffline));
        // The offline icon is gated behind NodeAvailabilityProvider (the viewer does not wrap in it), so it renders null.
        const offline = await page.evaluate(() => {
            const viewerCanvas = [...document.querySelectorAll('.react-flow')].pop();
            if (!viewerCanvas) return 0;
            return [...viewerCanvas.querySelectorAll('[data-testid^="node-offline"], .node-offline-icon')].filter((e) => e.getBoundingClientRect().width > 0).length;
        });
        record('AC-7', 'no offline/availability icon in the viewer', offline === 0, JSON.stringify({ offlineCount: offline }));

        // AC-10: the Settings and View-outputs buttons are always visible (computed opacity not 0, in the DOM).
        const visibility = await page.evaluate(() => {
            const ids = ['2', '3', '6'];
            return ids.map((id) => {
                const s = document.querySelector(`[data-testid="node-settings-button-${id}"]`);
                const o = document.querySelector(`[data-testid="node-outputs-button-${id}"]`);
                const check = (el) => {
                    if (!el) return { present: false };
                    const r = el.getBoundingClientRect();
                    const cs = getComputedStyle(el);
                    return { present: true, opacity: parseFloat(cs.opacity), width: r.width, height: r.height, visible: r.width > 0 && r.height > 0 && parseFloat(cs.opacity) > 0 };
                };
                return { id, settings: check(s), outputs: check(o) };
            });
        });
        for (const v of visibility) {
            record('AC-10', `node ${v.id} settings button is visible (opacity>0, in layout)`, v.settings.present && v.settings.visible, JSON.stringify(v.settings));
            record('AC-10', `node ${v.id} outputs button is visible (opacity>0, in layout)`, v.outputs.present && v.outputs.visible, JSON.stringify(v.outputs));
        }

        // AC-5: best-effort — a node whose snapshot lacks a propertiesSchema opens an empty Properties tab.
        // We cannot easily construct this case with the anomaly-detector fixture (all nodes have schemas). The loop
        // scenario checks the loop's schema. This is marked NOT VERIFIED here; the loop scenario covers a loop node
        // whose schema IS present. A node with no schema would need an unregistered node type, which the run would
        // reject. We note this as NOT VERIFIED.

    } finally {
        await browser.close();
    }
}

async function scenarioLoop() {
    const loopInfo = await loopDescriptor();
    const tableInfo = await nodeDescriptor('org.projectcontinuum.feature.base.analytics.node.CreateTableNodeModel');
    const splitInfo = await nodeDescriptor('org.projectcontinuum.feature.base.analytics.node.ConditionalSplitterNodeModel');
    if (!tableInfo || !splitInfo) throw new Error('CreateTable or ConditionalSplitter not registered in the node explorer');
    const loopWf = await buildLoopWorkflow({ loop: loopInfo, table: tableInfo, split: splitInfo });
    const workflowId = await startRun('loop', loopWf);
    const rec = await waitFinished(workflowId);
    console.log(`loop run workflowId=${workflowId} status=${rec.status}`);

    // Inspect the run record's nodeToOutputMap to know which nodes have outputs.
    const nodeToOutputMap = rec.data?.nodeToOutputMap ?? {};
    const nodeIdsWithOutputs = Object.keys(nodeToOutputMap);
    console.log('loop nodeToOutputMap keys:', JSON.stringify(nodeIdsWithOutputs));

    const { browser, page } = await launch({ height: 1200 });
    try {
        await page.goto(WORKBENCH_URL + '/', { waitUntil: 'networkidle2', timeout: 120000 });
        await openRunFromTree(page, 'loop', MANUAL_GROUP_LABEL);
        await waitForViewerReady(page);
        await page.click('.react-flow__controls-fitview').catch(() => {});
        await sleep(1500);
        await shot(page, 'loop-01-viewer-opened');

        const nodes = await viewerNodes(page);
        console.log('LOOP VIEWER NODES', JSON.stringify(nodes));
        const loopNode = nodes.find((n) => n.type === 'Loop');
        record('AC-4', 'the viewer shows the loop node (type Loop)', !!loopNode, JSON.stringify(loopNode?.id));

        // AC-1: the loop node shows a Settings button (loop-settings-button, not node-settings-button-<id>).
        const loopHasSettings = loopNode && loopNode.testIds.includes('loop-settings-button');
        record('AC-1', 'the loop node shows loop-settings-button', !!loopHasSettings, JSON.stringify(loopNode?.testIds));

        // AC-4: clicking the loop's Settings opens NodeDialog read-only with condition/maxIterations.
        await page.evaluate(() => document.querySelector('[data-testid="loop-settings-button"]').click());
        await page.waitForSelector('.MuiDialog-root', { timeout: 20000 });
        await sleep(1500);
        await shot(page, 'loop-02-settings-dialog');
        const dlg = await readSettingsDialog(page);
        // Loop nodes show only a Properties tab (no Retry Policy for loops).
        record('AC-4', 'clicking loop-settings-button opens NodeDialog with a Properties tab', !!dlg && dlg.tabs.some((t) => /Properties/i.test(t)), JSON.stringify(dlg?.tabs));
        record('AC-4', 'the loop dialog shows no Retry Policy tab (loops omit it)', !!dlg && !dlg.tabs.some((t) => /Retry Policy/i.test(t)), JSON.stringify(dlg?.tabs));
        record('AC-4', 'the Save button is disabled (read-only)', dlg?.saveDisabled === true, JSON.stringify({ saveDisabled: dlg?.saveDisabled }));
        // The Properties text should contain condition and maxIterations fields.
        record('AC-4', 'the loop Properties tab shows condition and maxIterations fields', !!dlg && /condition|Condition/i.test(dlg.propsText) && /maxIterations|Max/i.test(dlg.propsText), JSON.stringify(dlg?.propsText?.slice(0, 400)));
        await closeDialog(page);
        await sleep(800);

        // AC-2/AC-3: the loop node shows a View-outputs button ONLY when it has an entry in nodeToOutputMap.
        // The loop box itself may or may not have an output entry (the members usually do). Check what the run gave us.
        const loopHasOutputsEntry = nodeIdsWithOutputs.includes('L');
        const loopHasOutputsButton = loopNode && loopNode.testIds.includes('node-outputs-button-L');
        if (loopHasOutputsEntry) {
            record('AC-2', 'loop node L (has outputs entry) shows node-outputs-button-L', !!loopHasOutputsButton, JSON.stringify({ loopHasOutputsEntry, loopHasOutputsButton, testIds: loopNode?.testIds }));
        } else {
            record('AC-3', 'loop node L (no outputs entry) shows no node-outputs-button-L', !loopHasOutputsButton, JSON.stringify({ loopHasOutputsEntry, loopHasOutputsButton, testIds: loopNode?.testIds }));
        }

        // AC-2/AC-3: the member node m1 (ConditionalSplitter) — it has outputs "high" and "low".
        const m1Node = nodes.find((n) => n.id === 'm1');
        const m1HasOutputsEntry = nodeIdsWithOutputs.includes('m1');
        const m1HasOutputsButton = m1Node && m1Node.testIds.includes('node-outputs-button-m1');
        if (m1HasOutputsEntry) {
            record('AC-2', 'member m1 (has outputs entry) shows node-outputs-button-m1', !!m1HasOutputsButton, JSON.stringify({ m1HasOutputsEntry, m1HasOutputsButton, testIds: m1Node?.testIds }));
            // Click it and verify the outputs dialog opens.
            const btn = await page.evaluateHandle(() => document.querySelector('[data-testid="node-outputs-button-m1"]'));
            if (btn) {
                await btn.asElement().click();
                await page.waitForSelector('.MuiDialog-root', { timeout: 20000 });
                await waitFor(() => page.evaluate(() => !!document.querySelector('[data-testid="node-output-unavailable"]')
                    || (document.querySelector('[data-testid="node-output-table"] .MuiDataGrid-row')), 20000), 20000, 500);
                await sleep(800);
                await shot(page, 'loop-03-outputs-dialog-m1');
                const od = await readOutputsDialog(page);
                record('AC-2', 'clicking node-outputs-button-m1 opens the Node Outputs dialog', !!od && od.open, JSON.stringify(od));
                await closeDialog(page);
                await sleep(800);
            }
        } else {
            record('AC-3', 'member m1 (no outputs entry) shows no node-outputs-button-m1', !m1HasOutputsButton, JSON.stringify({ m1HasOutputsEntry, m1HasOutputsButton }));
        }

        // AC-2/AC-3: the seed node (CreateTable) — it has output "data".
        const seedNode = nodes.find((n) => n.id === 'seed');
        const seedHasOutputsEntry = nodeIdsWithOutputs.includes('seed');
        const seedHasOutputsButton = seedNode && seedNode.testIds.includes('node-outputs-button-seed');
        if (seedHasOutputsEntry) {
            record('AC-2', 'seed (has outputs entry) shows node-outputs-button-seed', !!seedHasOutputsButton, JSON.stringify({ seedHasOutputsEntry, seedHasOutputsButton, testIds: seedNode?.testIds }));
        } else {
            record('AC-3', 'seed (no outputs entry) shows no node-outputs-button-seed', !seedHasOutputsButton, JSON.stringify({ seedHasOutputsEntry, seedHasOutputsButton }));
        }

        // AC-7: no Play/Reset/offline in the viewer (loop scenario).
        const playReset = await page.evaluate(() => {
            const play = [...document.querySelectorAll('[data-testid^="node-play-button-"]')].filter((e) => e.getBoundingClientRect().width > 0);
            const reset = [...document.querySelectorAll('[data-testid^="node-reset-button-"]')].filter((e) => e.getBoundingClientRect().width > 0);
            return { play: play.length, reset: reset.length };
        });
        record('AC-7', 'no node-play-button-* in the loop viewer', playReset.play === 0, JSON.stringify(playReset));
        record('AC-7', 'no node-reset-button-* in the loop viewer', playReset.reset === 0, JSON.stringify(playReset));

        // AC-10: loop buttons always visible.
        const loopVisibility = await page.evaluate(() => {
            const s = document.querySelector('[data-testid="loop-settings-button"]');
            const check = (el) => {
                if (!el) return { present: false };
                const r = el.getBoundingClientRect();
                const cs = getComputedStyle(el);
                return { present: true, opacity: parseFloat(cs.opacity), width: r.width, height: r.height, visible: r.width > 0 && r.height > 0 && parseFloat(cs.opacity) > 0 };
            };
            // Also check the loop's outputs button if present.
            const o = document.querySelector('[data-testid="node-outputs-button-L"]');
            return { settings: check(s), outputs: check(o) };
        });
        record('AC-10', 'loop settings button is visible (opacity>0)', loopVisibility.settings.present && loopVisibility.settings.visible, JSON.stringify(loopVisibility.settings));
        if (loopHasOutputsEntry) {
            record('AC-10', 'loop outputs button is visible (opacity>0)', loopVisibility.outputs.present && loopVisibility.outputs.visible, JSON.stringify(loopVisibility.outputs));
        }

        // AC-6: double-click a node with outputs (m1 or seed) opens NodeOutputViewer.
        const dblclickTarget = m1HasOutputsEntry ? 'm1' : (seedHasOutputsEntry ? 'seed' : null);
        if (dblclickTarget) {
            const box = await page.evaluate((id) => {
                const n = [...document.querySelectorAll(`.react-flow__node[data-id="${id}"]`)].filter((e) => e.getBoundingClientRect().width > 0).pop();
                const r = n?.getBoundingClientRect();
                return r ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
            }, dblclickTarget);
            if (box) {
                await page.mouse.move(box.x, box.y);
                await page.mouse.down({ clickCount: 1 }); await page.mouse.up({ clickCount: 1 });
                await page.mouse.down({ clickCount: 2 }); await page.mouse.up({ clickCount: 2 });
                await sleep(1500);
                await page.waitForSelector('.MuiDialog-root', { timeout: 20000 });
                await waitFor(() => page.evaluate(() => !!document.querySelector('[data-testid="node-output-unavailable"]')
                    || (document.querySelector('[data-testid="node-output-table"] .MuiDataGrid-row')), 20000), 20000, 500);
                await sleep(800);
                await shot(page, 'loop-04-dblclick-outputs');
                const dd = await readOutputsDialog(page);
                record('AC-6', `double-clicking ${dblclickTarget} (has outputs) opens the Node Outputs dialog`, !!dd && dd.open, JSON.stringify(dd));
                await closeDialog(page);
                await sleep(800);
            } else {
                record('AC-6', `double-clicking ${dblclickTarget} (has outputs) opens the Node Outputs dialog`, false, 'node not found');
            }
        } else {
            record('AC-6', 'double-click a node with outputs opens the Node Outputs dialog', false, 'no node with outputs to double-click');
        }
    } finally {
        await browser.close();
    }
}

// AC-5: a node whose snapshot has no propertiesSchema opens the dialog read-only with an empty Properties tab
// rather than throwing or showing a blank page. We construct this case by intercepting the run-record response the
// viewer fetches (GET /api-server/api/v1/workflow-runs/<id>) and stripping propertiesSchema/propertiesUISchema from
// one node in the snapshot, simulating an unregistered node type whose schema was never stored. The viewer also
// subscribes to a live MQTT update for the run (ExecutionService.watch), which re-delivers the UNMODIFIED snapshot
// and would overwrite our stripped copy; block that WebSocket (as terminate-status.mjs does for its noLive case) so
// only the intercepted REST read feeds the viewer.
const NO_LIVE_ERROR = /^(console|pageerror) .*live-channel-blocked/;

async function scenarioNoSchema() {
    const workflowId = await startRun('noschema', fixture);
    await waitFinished(workflowId);
    console.log(`noschema run workflowId=${workflowId} status=FINISHED`);

    const { browser, page } = await launch({
        height: 1200,
        allow: [NO_LIVE_ERROR],
        // Intercept the run-record GET and strip the schema from node "2" (CreateTable).
        intercept: async (req, u) => {
            if (req.method() === 'GET' && /^\/api-server\/api\/v1\/workflow-runs\/[^/]+$/.test(u.pathname)) {
                // Let the real request go through, then modify the JSON.
                const target = API + u.pathname.replace('/api-server', '') + u.search;
                try {
                    const r = await fetch(target, { headers: { ...req.headers(), 'x-continuum-user-id': 'anonymous' } });
                    const body = await r.json();
                    const snap = body?.data?.workflowSnapshot;
                    if (snap?.nodes) {
                        for (const n of snap.nodes) {
                            if (n.id === '2') {
                                n.data.propertiesSchema = undefined;
                                n.data.propertiesUISchema = undefined;
                            }
                        }
                    }
                    req.respond({ status: r.status, contentType: 'application/json', body: JSON.stringify(body) });
                    return true;
                } catch (e) {
                    req.respond({ status: 502, body: String(e) });
                    return true;
                }
            }
            return false;
        },
    });
    // Block the MQTT WebSocket so the viewer only follows the intercepted REST read (see the note above).
    await page.evaluateOnNewDocument(() => {
        const Native = window.WebSocket;
        window.WebSocket = class extends Native {
            constructor(url, protocols) { super(/\/mqtt(\?|$|\/)/.test(String(url)) ? 'ws://127.0.0.1:1/live-channel-blocked' : url, protocols); }
        };
    });
    try {
        await page.goto(WORKBENCH_URL + '/', { waitUntil: 'networkidle2', timeout: 120000 });
        await openRunFromTree(page, 'noschema', MANUAL_GROUP_LABEL);
        await waitForViewerReady(page);
        await page.click('.react-flow__controls-fitview').catch(() => {});
        await sleep(1500);
        await shot(page, 'noschema-01-viewer-opened');

        // Verify the node is present and shows a settings button.
        const nodes = await viewerNodes(page);
        const node2 = nodes.find((n) => n.id === '2');
        record('AC-5', 'node 2 (schema stripped) is rendered in the viewer', !!node2, JSON.stringify(node2?.id));
        record('AC-5', 'node 2 (schema stripped) shows node-settings-button-2', node2 && node2.testIds.includes('node-settings-button-2'), JSON.stringify(node2?.testIds));

        // Click the settings button — the dialog should open with an empty Properties tab (no throw, no blank page).
        await page.evaluate(() => document.querySelector('[data-testid="node-settings-button-2"]').click());
        await page.waitForSelector('.MuiDialog-root', { timeout: 20000 });
        await sleep(1500);
        await shot(page, 'noschema-02-settings-dialog');
        const dlg = await readSettingsDialog(page);
        // The dialog opens (not a blank page / no throw).
        record('AC-5', 'clicking settings on a schema-less node opens NodeDialog (no throw, no blank page)', !!dlg && dlg.open, JSON.stringify(dlg));
        // The Properties tab is present.
        record('AC-5', 'the schema-less node shows a Properties tab', !!dlg && dlg.tabs.some((t) => /Properties/i.test(t)), JSON.stringify(dlg?.tabs));
        // The Save button is disabled (read-only).
        record('AC-5', 'the schema-less node dialog Save button is disabled (read-only)', dlg?.saveDisabled === true, JSON.stringify({ saveDisabled: dlg?.saveDisabled }));
        // The dialog did not throw a page error — the browser-error check at the end of this scenario covers that.
        // Capture the Properties text to show it is empty (no fields) but the dialog shell is intact.
        record('AC-5', 'the schema-less node Properties tab renders (dialog shell present, not a blank page)', !!dlg && dlg.propsText.includes('CANCEL') && dlg.propsText.includes('SAVE CHANGES'), JSON.stringify(dlg?.propsText?.slice(0, 300)));
        await closeDialog(page);
        await sleep(800);
    } finally {
        await browser.close();
    }
}

await runScenarios('viewer-node-actions', [
    { name: 'regular', run: scenarioRegular },
    { name: 'loop', run: scenarioLoop },
    { name: 'noschema', run: scenarioNoSchema },
]);
finishSuite('viewer-node-actions');
