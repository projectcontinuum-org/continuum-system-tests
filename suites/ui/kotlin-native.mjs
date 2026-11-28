// Browser scenarios for the Kotlin Script node's code editor when it is a native Theia editor on a temp file in the
// workspace, served by the fwcd.kotlin extension (completion, hover and diagnostics from the names the node reports).
//
// This suite sits next to kotlin-lsp.mjs, which covers the earlier bridge-based editor; the two describe different
// products and only this one applies to a workbench without the bridge.
//
// Needs only a running workbench, NO platform stack: the node dialog is built from the schema stored in the `.cwf`
// (the `/api-server` and `/credentials-server` 404s in the console are expected). The node reports the names its script can use
// (`options.scriptContext`); the suite builds that report from the real source of the node's API in continuum-feature-base
// (FEATURE_BASE_DIR overrides) and SKIPs when it is absent.
//
// The workbench must have been started on a seeded configuration directory (scripts/seed-kotlin-settings.js: bundled
// server; workspace trust is left at Theia's default and openWorkflow approves it) and with JDK 21 on the PATH. It is a development build (webpack module ids are paths),
// because the suite reaches Monaco through the webpack runtime.
//
// Run (from continuum-system-tests):
//   WORKBENCH_URL=http://127.0.0.1:3005 SHOT_DIR=/abs/dir node suites/ui/kotlin-native.mjs
//   ONLY=<name>[,<name>...]   scenarios: sweep editor diagnostics completion hover header save cleanup basic explorer
// Test data lives in a temp workspace systest-<runId>-kotlin-native-* that is removed at the end (KEEP=1 keeps it).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { reportedContextFromFeatureSource } from '../../lib/kotlin-script.mjs';

const runId = Date.now().toString(36);
if (!process.env.SHOT_DIR) process.env.SHOT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), `systest-${runId}-kotlin-native-shots-`));
const { puppeteer, WORKBENCH_URL, sleep, record, results, shot, openWorkflow, saveWorkflow, readCwf } = await import('./lib.mjs');

const READY_MS = +(process.env.READY_TIMEOUT_MS || 150000);
const ONLY = process.env.ONLY ? process.env.ONLY.split(',') : null;
const SCRIPTS = '.continuum-scripts';
const ws = fs.mkdtempSync(path.join(os.tmpdir(), `systest-${runId}-kotlin-native-`));
const notVerified = [];
const nv = (id, name, why) => { notVerified.push({ id, name, why }); console.log(`NOT VERIFIED  ${id}  ${name}  -- ${why}`); };

const REPORTED = reportedContextFromFeatureSource();
const SCRIPT_MODEL = 'org.projectcontinuum.feature.base.analytics.node.KotlinScriptNodeModel';
const SCHEMA = { type: 'object', properties: { script: { type: 'string', title: 'Kotlin Script', minLength: 1 } }, required: ['script'] };
const UI = (context) => ({ type: 'VerticalLayout', elements: [{ type: 'Control', scope: '#/properties/script', options: { format: 'code', language: 'kotlin', rows: 15, ...(context ? { scriptContext: context } : {}) } }] });
const node = (id, script, context) => ({
  id, type: 'BaseNode', position: { x: 300, y: 200 }, width: 224, height: 100, selected: false, dragging: false, positionAbsolute: { x: 300, y: 200 },
  data: { id: SCRIPT_MODEL, nodeModel: SCRIPT_MODEL, title: 'Kotlin Script', subTitle: 'Kotlin Script', description: 'Kotlin Script', icon: '', busy: null, inputs: { data: { name: 'input table', contentType: 'application/json' } }, outputs: { data: { name: 'output table', contentType: 'application/json' } }, properties: { script }, propertiesSchema: SCHEMA, propertiesUISchema: UI(context), status: null, nodeProgress: null }
});
const writeCwf = (name, script, context = REPORTED.context) => {
  fs.writeFileSync(path.join(ws, `${name}.cwf`), JSON.stringify({ id: `wf-${runId}-${name}`, name: `${name}.cwf`, active: false, edges: [], nodes: [node('k1', script, context)] }));
};

const waitFor = async (read, pred, timeout, step = 300) => {
  const t0 = Date.now(); let last;
  while (Date.now() - t0 < timeout) { last = await read(); if (pred(last)) return last; await sleep(step); }
  return last;
};
const scriptsDir = () => path.join(ws, SCRIPTS);
const allEditorFolders = () => (fs.existsSync(scriptsDir()) ? fs.readdirSync(scriptsDir()).filter((n) => /^ctx[a-z0-9]{16}$/.test(n)) : []);
// Browser sessions of earlier scenarios are closed without closing their dialogs, so their folders stay until the next
// start sweeps them; a scenario therefore looks only at the folders that appeared after it started.
let baseline = new Set();
const markBaseline = () => { baseline = new Set(allEditorFolders()); };
const editorFolders = () => allEditorFolders().filter((n) => !baseline.has(n));

/** Test hooks inside the workbench page: Monaco through the webpack runtime of the development build. */
async function installProbe(page) {
  return page.evaluate(() => {
    if (window.__nat) return true;
    let req;
    window.webpackChunk_continuum_workbench.push([[Symbol('nat')], {}, (r) => { req = r; }]);
    const monaco = req('../node_modules/@theia/monaco-editor-core/esm/vs/editor/editor.api.js');
    const dialogEditors = () => monaco.editor.getEditors().filter((e) => e.getDomNode() && e.getDomNode().closest('[role="dialog"]'));
    const visible = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
    window.__nat = {
      visible,
      editorInfo: () => { const e = dialogEditors()[0]; if (!e) return null; const m = e.getModel(); return { uri: m.uri.toString(), lang: m.getLanguageId(), value: m.getValue(), rendered: [...e.getDomNode().querySelectorAll('.view-lines .view-line')].map((l) => l.textContent.replace(/\u00a0/g, ' ')), lineNumbers: [...e.getDomNode().querySelectorAll('.line-numbers')].map((l) => l.textContent) }; },
      markers: () => { const e = dialogEditors()[0]; if (!e) return []; const m = e.getModel(); return monaco.editor.getModelMarkers({ resource: m.uri }).map((k) => ({ owner: k.owner, severity: k.severity, message: k.message, line: k.startLineNumber, text: m.getValueInRange(k) })); },
      languageIds: () => monaco.languages.getLanguages().map((l) => l.id),
      dismiss: () => { const e = dialogEditors()[0]; if (e) { e.trigger('nat', 'hideSuggestWidget', {}); } },
      wordRect: (word) => {
        const root = document.querySelector('[role="dialog"]');
        for (const line of root.querySelectorAll('.view-lines .view-line')) {
          const nodes = []; const w = document.createTreeWalker(line, NodeFilter.SHOW_TEXT); let n;
          while ((n = w.nextNode())) nodes.push(n);
          const full = nodes.map((x) => x.textContent).join('').replace(/\u00a0/g, ' ');
          const at = full.indexOf(word);
          if (at < 0) continue;
          const find = (off) => { let acc = 0; for (const x of nodes) { if (off <= acc + x.textContent.length) return [x, off - acc]; acc += x.textContent.length; } return null; };
          const a = find(at); const b = find(at + word.length);
          if (!a || !b) continue;
          const range = document.createRange(); range.setStart(a[0], a[1]); range.setEnd(b[0], b[1]);
          const r = range.getBoundingClientRect();
          if (r.width > 0) return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
        }
        return null;
      }
    };
    return true;
  });
}

const info = (page) => page.evaluate(() => window.__nat.editorInfo());
const markers = (page) => page.evaluate(() => window.__nat.markers());
const suggestLabels = (page) => page.evaluate(() => [...document.querySelectorAll('.suggest-widget')].filter(window.__nat.visible)
  .flatMap((w) => [...w.querySelectorAll('.monaco-list-row .label-name')].map((r) => r.innerText.trim().replace(/[\s(<:].*$/s, ''))));
const hoverText = (page) => page.evaluate(() => [...document.querySelectorAll('.monaco-hover')].filter(window.__nat.visible).map((h) => h.innerText.replace(/\s+/g, ' ').trim()).filter(Boolean).join(' || '));

async function openGear(page, nodeId = 'k1') {
  await page.waitForSelector(`[data-testid="node-settings-button-${nodeId}"]`, { timeout: 30000 });
  await sleep(800);
  await page.evaluate((id) => document.querySelector(`[data-testid="node-settings-button-${id}"]`).click(), nodeId);
  await page.waitForSelector('[data-testid="script-editor-native"] .monaco-editor', { timeout: 30000 });
  await sleep(500);
}
async function pressDialogButton(page, label) {
  const clicked = await page.evaluate((text) => {
    const d = document.querySelector('[role="dialog"]');
    const b = d && [...d.querySelectorAll('button')].find((x) => x.innerText.trim().toLowerCase() === text.toLowerCase());
    if (!b || b.disabled) return false;
    b.click(); return true;
  }, label);
  await waitFor(() => page.evaluate(() => document.querySelectorAll('[role="dialog"]').length), (n) => n === 0, 10000);
  await sleep(600);
  return clicked;
}
async function focusEditor(page) {
  const box = await page.evaluate(() => { const el = document.querySelector('[role="dialog"] .monaco-editor .view-lines'); const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width }; });
  await page.mouse.click(box.x + Math.min(box.w / 2, 300), box.y + 8);
}
async function typeAtEnd(page, text) {
  await focusEditor(page);
  await page.keyboard.down('Control'); await page.keyboard.press('End'); await page.keyboard.up('Control');
  await page.keyboard.type(text, { delay: 30 });
}

async function session(file, fn) {
  markBaseline();
  const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox'], defaultViewport: { width: 1700, height: 1000 } });
  const page = await browser.newPage();
  const errs = [];
  page.on('pageerror', (e) => errs.push(e.message.split('\n')[0].slice(0, 200)));
  try {
    await openWorkflow(page, ws, file);
    await installProbe(page);
    await fn(page);
  } catch (e) {
    await shot(page, `native-crash-${file}`).catch(() => {});
    throw e;
  } finally {
    const fresh = [...new Set(errs)].filter((e) => !/api-server|credentials-server|disposed/i.test(e));
    if (fresh.length) console.log(`PAGE ERRORS [${file}] ${fresh.slice(0, 6).join(' | ')}`);
    await browser.close();
  }
}

// ---------------------------------------------------------------------------------------------- scenarios
async function scenarioSweep() {
  // A folder a closed tab left behind (no lease) is removed when the workbench starts.
  fs.mkdirSync(path.join(scriptsDir(), 'ctxdead000000000000'), { recursive: true });
  fs.writeFileSync(path.join(scriptsDir(), 'ctxdead000000000000', 'Script.kt'), 'package ctxdead000000000000\n');
  fs.writeFileSync(path.join(ws, 'keep.txt'), 'x');
  writeCwf('sweep', '// sweep\n');
  await session('sweep.cwf', async (page) => {
    const gone = await waitFor(() => !fs.existsSync(path.join(scriptsDir(), 'ctxdead000000000000')), (v) => v, 20000);
    record('sweep', 'a leftover editor folder is removed at start', gone === true);
    record('sweep', 'files outside the hidden folder are untouched', fs.existsSync(path.join(ws, 'keep.txt')));
  });
}

async function scenarioEditor() {
  writeCwf('editor', 'val answer = 42\n');
  await session('editor.cwf', async (page) => {
    await openGear(page);
    const state = await waitFor(() => info(page), (i) => i && i.uri.includes(`/${SCRIPTS}/ctx`), 15000);
    await shot(page, 'native-editor-open');
    record('editor', 'the dialog edits a temp file under the workspace', !!state && state.uri.includes(`/${SCRIPTS}/ctx`) && state.uri.endsWith('/Script.kt'), state && state.uri);
    record('editor', 'the model has the Kotlin language id the extension answers for', !!state && state.lang === 'kotlin', state && state.lang);
    record('editor', 'the dialog editor is the native one', (await page.$('[data-testid="script-editor-native"]')) !== null);
    const folders = editorFolders();
    record('editor', 'the editor folder holds the script, the declarations and a lease', folders.length === 1 && ['Script.kt', 'ScriptFlowVariables.kt', '.lease'].every((f) => fs.existsSync(path.join(scriptsDir(), folders[0], f))), folders.join(','));
    record('editor', 'the folder is ignored by git', fs.existsSync(path.join(scriptsDir(), '.gitignore')) && fs.readFileSync(path.join(scriptsDir(), '.gitignore'), 'utf8').trim() === '*');
  });
}

async function scenarioHeader() {
  writeCwf('header', 'val answer = 42\nanswer\n');
  await session('header.cwf', async (page) => {
    await openGear(page);
    const s = await waitFor(() => info(page), (i) => i && i.rendered.length > 0, 10000);
    const shown = s.rendered.join('\n').trim();
    record('header', 'the wrapper lines are hidden: only the user\'s text is rendered', shown === 'val answer = 42\nanswer', JSON.stringify(shown));
    record('header', 'the file itself has the wrapper', /^package ctx[a-z0-9]{16}$/m.test(s.value) && /fun script\(/.test(s.value));
    const numbers = s.lineNumbers.map((n) => n.trim()).filter(Boolean);
    record('header', 'line numbers start at 1', numbers[0] === '1', numbers.join(','));
  });
}

async function scenarioDiagnostics() {
  writeCwf('diagnostics', 'val n: Int = "text"\n');
  await session('diagnostics.cwf', async (page) => {
    await openGear(page);
    const found = await waitFor(() => markers(page), (ms) => ms.some((m) => m.severity === 8), READY_MS, 800);
    await shot(page, 'native-diagnostics');
    const error = (found || []).find((m) => m.severity === 8);
    record('diagnostics', 'the type error is flagged on the user\'s text', !!error && error.text === '"text"', error ? `${error.message} @ ${error.text}` : 'no error marker');
    record('diagnostics', 'no marker for the wrapper or the flow variables the node reports', (found || []).every((m) => !/Unresolved reference: (row|flow)/.test(m.message)), JSON.stringify((found || []).map((m) => m.message)));
  });
}

async function scenarioCompletion() {
  writeCwf('completion', '// systest\n');
  await session('completion.cwf', async (page) => {
    await openGear(page);
    await waitFor(() => markers(page), () => false, 1000);
    await typeAtEnd(page, 'flow.');
    let labels = [];
    const t0 = Date.now();
    while (Date.now() - t0 < READY_MS) {
      labels = await waitFor(() => suggestLabels(page), (l) => ['get', 'set', 'all'].every((w) => l.includes(w)), 10000);
      if (['get', 'set', 'all'].every((w) => labels.includes(w))) break;
      await page.evaluate(() => window.__nat.dismiss());
      await sleep(2500);
      await page.keyboard.down('Control'); await page.keyboard.press('Space'); await page.keyboard.up('Control');
    }
    await shot(page, 'native-completion');
    record('completion', '`flow.` offers the members the node reports', ['get', 'set', 'all'].every((w) => labels.includes(w)), labels.slice(0, 12).join(','));
    const geometry = await page.evaluate(() => { const w = [...document.querySelectorAll('.suggest-widget')].find(window.__nat.visible); const d = document.querySelector('[role="dialog"]'); if (!w) return null; const b = w.getBoundingClientRect(); const db = d.getBoundingClientRect(); return { inViewport: b.bottom <= window.innerHeight && b.right <= window.innerWidth, w: Math.round(b.width), h: Math.round(b.height), dialogBottom: Math.round(db.bottom), widgetBottom: Math.round(b.bottom) }; });
    record('completion', 'the suggestion list is fully visible', !!geometry && geometry.inViewport && geometry.h > 20, JSON.stringify(geometry));
    await page.evaluate(() => window.__nat.dismiss());
    const dialogStillOpen = await page.evaluate(() => document.querySelectorAll('[role="dialog"]').length === 1);
    record('completion', 'typing in the editor does not leak keys to the canvas or close the dialog', dialogStillOpen);
  });
}

async function scenarioHover() {
  writeCwf('hover', 'flow.set("a", 1)\n');
  await session('hover.cwf', async (page) => {
    await openGear(page);
    const t0 = Date.now(); let text = '';
    while (Date.now() - t0 < READY_MS && !/ScriptFlowVariables|Sets or updates|fun set/i.test(text)) {
      const p = await page.evaluate(() => window.__nat.wordRect('set'));
      if (!p) { await sleep(500); continue; }
      await page.mouse.move(p.x - 40, p.y + 30); await page.mouse.move(p.x, p.y, { steps: 6 });
      text = await waitFor(() => hoverText(page), (t) => !!t, 4000, 250);
    }
    await shot(page, 'native-hover');
    record('hover', 'hovering `set` shows the node\'s signature and documentation', /fun set|Sets or updates/i.test(text), text.slice(0, 160));
  });
}

async function scenarioSave() {
  writeCwf('save', 'val answer = 42\n');
  await session('save.cwf', async (page) => {
    await openGear(page);
    await typeAtEnd(page, 'answer + 1');
    await sleep(500);
    const typed = await info(page);
    record('save', 'the model\'s user text is what was typed', !!typed && typed.value.includes('answer + 1'), JSON.stringify(typed?.value));
    const clicked = await pressDialogButton(page, 'Save changes');
    await saveWorkflow(page);
    const cwf = await readCwf(path.join(ws, 'save.cwf'), (c) => c.nodes[0].data.properties.script.includes('answer + 1'));
    const stored = cwf.nodes[0].data.properties.script;
    record('save', 'the stored script is exactly the typed text, with no wrapper', clicked && stored === 'val answer = 42\nanswer + 1', JSON.stringify(stored));
  });
}

async function scenarioCleanup() {
  writeCwf('cleanup', '// cleanup\n');
  await session('cleanup.cwf', async (page) => {
    await openGear(page);
    const open = await waitFor(() => editorFolders().length, (n) => n === 1, 10000);
    await pressDialogButton(page, 'Cancel');
    const gone = await waitFor(() => editorFolders().length, (n) => n === 0, 15000);
    record('cleanup', 'closing the dialog removes its folder', open === 1 && gone === 0, `open=${open} after=${gone}`);
    await openGear(page);
    await waitFor(() => editorFolders().length, (n) => n === 1, 10000);
    await pressDialogButton(page, 'Cancel');
    record('cleanup', 'a second open and close also leaves nothing behind', (await waitFor(() => editorFolders().length, (n) => n === 0, 15000)) === 0);
  });
}

// A Kotlin editor whose node reports no names (or a malformed report) still gets the standard library and Java.
async function awaitLabels(page, wanted) {
  let labels = [];
  const t0 = Date.now();
  while (Date.now() - t0 < READY_MS) {
    labels = await waitFor(() => suggestLabels(page), (l) => wanted.every((w) => l.includes(w)), 10000);
    if (wanted.every((w) => labels.includes(w))) break;
    await page.evaluate(() => window.__nat.dismiss());
    await sleep(2500);
    await page.keyboard.down('Control'); await page.keyboard.press('Space'); await page.keyboard.up('Control');
  }
  return labels;
}

async function scenarioBasic() {
  writeCwf('basic', 'val n: Int = "text"\n', null);
  await session('basic.cwf', async (page) => {
    await openGear(page);
    const state = await waitFor(() => info(page), (i) => i && i.uri.includes(`/${SCRIPTS}/ctx`), 15000);
    record('basic', 'a Kotlin editor without a report is the native one', (await page.$('[data-testid="script-editor-native"]')) !== null && !!state);
    const folders = editorFolders();
    const files = folders.length === 1 ? fs.readdirSync(path.join(scriptsDir(), folders[0])).sort() : [];
    record('basic', 'its folder has the script and a lease but no declarations file', files.join(',') === '.lease,Script.kt', files.join(','));
    record('basic', 'the wrapper is neutral: no parameters, no flow variables', /fun script\(\): Any\? = run \{/.test(state.value) && !/row|flow/.test(state.value.split('\n').slice(0, 2).join('\n')), JSON.stringify(state.value.split('\n').slice(0, 2)));
    const found = await waitFor(() => markers(page), (ms) => ms.some((m) => m.severity === 8), READY_MS, 800);
    const error = (found || []).find((m) => m.severity === 8);
    await shot(page, 'basic-diagnostics');
    record('basic', 'a type mismatch is flagged', !!error && error.text === '"text"', error ? error.message : 'no error marker');
    await typeAtEnd(page, 'java.util.ArrayList<String>().');
    const javaLabels = await awaitLabels(page, ['add', 'remove', 'addAll']);
    await shot(page, 'basic-completion');
    record('basic', 'a Java object (`java.util.ArrayList<String>().`) offers its members', ['add', 'remove', 'addAll'].every((w) => javaLabels.includes(w)), javaLabels.slice(0, 10).join(','));
    await page.evaluate(() => window.__nat.dismiss());
    // Replace the unfinished line: it would otherwise swallow the next one into a single expression.
    await page.keyboard.down('Shift'); await page.keyboard.press('Home'); await page.keyboard.up('Shift');
    await page.keyboard.press('Backspace');
    await typeAtEnd(page, 'listOf(1).');
    const members = await awaitLabels(page, ['size', 'contains', 'first']);
    record('basic', '`listOf(1).` offers the standard library members', ['size', 'contains', 'first'].every((w) => members.includes(w)), members.slice(0, 10).join(','));
    await page.evaluate(() => window.__nat.dismiss());
    const clicked = await pressDialogButton(page, 'Save changes');
    await saveWorkflow(page);
    const cwf = await readCwf(path.join(ws, 'basic.cwf'), (c) => c.nodes[0].data.properties.script.includes('listOf(1).'));
    const stored = cwf.nodes[0].data.properties.script;
    record('basic', 'the saved text is only what the user typed, with no wrapper', clicked && stored.startsWith('val n: Int = "text"\n') && stored.includes('listOf(1).') && !stored.includes('java.util.') && !/package ctx|fun script/.test(stored), JSON.stringify(stored));
    const gone = await waitFor(() => editorFolders().length, (n) => n === 0, 15000);
    record('basic', 'closing the dialog removes the temp folder', gone === 0, `after=${gone}`);
  });
  writeCwf('basicbad', 'val m = 1\n', { bindings: 'nonsense', declarations: 5 });
  await session('basicbad.cwf', async (page) => {
    await openGear(page);
    const state = await waitFor(() => info(page), (i) => i && i.uri.includes(`/${SCRIPTS}/ctx`), 15000);
    const folders = editorFolders();
    const files = folders.length === 1 ? fs.readdirSync(path.join(scriptsDir(), folders[0])).sort() : [];
    record('basic', 'a malformed report gives the basic mode too, and is not used in the wrapper', !!state && files.join(',') === '.lease,Script.kt' && /fun script\(\): Any\? = run \{/.test(state.value) && !/nonsense/.test(state.value), files.join(','));
  });
}

async function scenarioExplorer() {
  writeCwf('explorer', '// explorer\n');
  await session('explorer.cwf', async (page) => {
    await openGear(page);
    await waitFor(() => editorFolders().length, (n) => n === 1, 10000);
    await sleep(1500);
    const tree = await page.evaluate(() => [...document.querySelectorAll('.theia-TreeNode')].map((n) => n.innerText.trim()));
    const explorerShown = tree.some((t) => /\.cwf$/.test(t));
    if (!explorerShown) return nv('explorer', 'the hidden folder is not in the Explorer', 'the Explorer tree is not rendered behind the dialog');
    record('explorer', 'the Explorer lists the workspace but not the hidden folder', !tree.some((t) => t.includes(SCRIPTS)), tree.join(' | '));
  });
}

const SCENARIOS = { sweep: scenarioSweep, editor: scenarioEditor, header: scenarioHeader, diagnostics: scenarioDiagnostics, completion: scenarioCompletion, hover: scenarioHover, save: scenarioSave, cleanup: scenarioCleanup, basic: scenarioBasic, explorer: scenarioExplorer };

if (REPORTED.skip) {
  console.log(`SKIP  ${REPORTED.skip}`);
  fs.rmSync(ws, { recursive: true, force: true });
  process.exit(0);
}
try {
  for (const [name, run] of Object.entries(SCENARIOS)) {
    if (ONLY && !ONLY.includes(name)) continue;
    console.log(`--- ${name}`);
    try { await run(); } catch (e) { record(name, 'scenario ran to the end', false, String(e && e.message).slice(0, 200)); }
  }
} finally {
  if (!process.env.KEEP) fs.rmSync(ws, { recursive: true, force: true });
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length} passed, ${failed.length} failed, ${notVerified.length} not verified`);
process.exit(failed.length ? 1 : 0);
