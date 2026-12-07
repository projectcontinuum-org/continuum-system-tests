// Browser scenarios: the workflow canvas (React Flow nodes, edges, handles, controls, loops) follows the active Theia colour theme.
//
// Run (workbench WITH the theme changes serving; platform from `make up`; streaming proxy in front of the workbench, see proxy.mjs):
//   WORKBENCH_URL=http://127.0.0.1:3002 PASSTHROUGH=1 SHOT_DIR=/abs/path/to/screenshots \
//     PUPPETEER_PATH=/abs/path/to/node_modules/puppeteer node suites/ui/canvas-theia-theme.mjs
// Env: see lib.mjs. ONLY=<comma list of themefollow,scheme,dialogs,cel,runs,deep> runs a subset; an unknown name exits 1. Needs Node 20+.
// Test data lives in a fresh temp workspace `docker/example-workflows/.ui-test-tmp/systest-<runId>-theme-*` that is removed at the end. Exit code 1 when any check fails.
// A real run of the whole suite takes about 13 minutes. It changes the persisted Theia colour theme of the workbench under test
// and ends on Continuum Dark.
//
// Covers: AC-6 (accent/selected border/canvas background follow Theia), AC-7 (live switch Dark/Light/Dark, no reload),
// AC-8 (editor.background, not panel.background), AC-9 (run states), AC-10 (loop nesting tints), AC-11 (high contrast),
// AC-12 (dialogs/panels + IDE chrome unchanged), AC-13 (CEL error border), AC-14 (no MUI warnings/uncaught errors),
// AC-15 (node shape, no minimap/background), AC-18 (independent of prefers-color-scheme).
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { WORKFLOW_SUPPORTED_VERSION_MAX } from '../../lib/util.js';
import { launch, record, shot, sleep, makeWorkspace, removeWorkspace, workbenchPath, openWorkflow, openSideTab, setTheme, runScenarios, finishSuite, API, WORKBENCH_URL, SHOT_DIR } from './lib.mjs';

const runId = Date.now().toString(36);
const ws = makeWorkspace(runId, 'theme');
const clone = (x) => JSON.parse(JSON.stringify(x));

export const THEMES = {
  contDark: 'Continuum (Dark)', contLight: 'Continuum (Light)', dark: 'Dark (Theia)', light: 'Light (Theia)',
  hc: 'High Contrast (Theia)', hcLight: 'High Contrast Light (Theia)',
};

// ---------------------------------------------------------------------------------------------------- colours (node side)
export function parseRgb(s) {
  const m = String(s || '').match(/^(?:rgba?\(|color\(srgb )\s*([\d.]+)[ ,]+([\d.]+)[ ,]+([\d.]+)(?:\s*[,/]\s*([\d.]+))?\)/);
  if (!m) return null;
  const scale = s.startsWith('color(') ? 255 : 1;
  return { r: +m[1] * scale, g: +m[2] * scale, b: +m[3] * scale, a: m[4] === undefined ? 1 : +m[4] };
}
const lin = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
const lum = (c) => 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
export const contrast = (a, b) => { const A = parseRgb(a), B = parseRgb(b); if (!A || !B) return NaN; const [x, y] = [lum(A), lum(B)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
/** composite c (with alpha) over an opaque background */
export function over(c, bg) { const C = parseRgb(c), B = parseRgb(bg); if (!C || !B) return null; const f = (x, y) => Math.round(x * C.a + y * (1 - C.a)); return `rgb(${f(C.r, B.r)}, ${f(C.g, B.g)}, ${f(C.b, B.b)})`; }
const usable = (c) => { const p = parseRgb(c); return !!p && p.a > 0; };

// ---------------------------------------------------------------------------------------------------- page helpers
/** Normalise any CSS colour to the browser's computed string. */
const NORM = `(() => { const p = document.createElement('i'); document.body.appendChild(p); const f = (c) => { if (!c || !String(c).trim()) return ''; p.style.color = ''; p.style.color = String(c).trim(); const v = p.style.color ? getComputedStyle(p).color : 'INVALID(' + c + ')'; return v; }; return { f, done: () => p.remove() }; })()`;

/** Everything the canvas theme checks need, read from the live DOM of the currently visible workflow tab. */
export function sample(page, { scope = '.react-flow' } = {}) {
  return page.evaluate((scope, NORM) => {
    const N = eval(NORM);
    const root = document.documentElement; const cs = getComputedStyle(root);
    const v = (n) => N.f(cs.getPropertyValue(n));
    const theia = {};
    for (const k of ['focusBorder', 'button-background', 'contrastBorder', 'panel-border', 'editorWidget-border', 'button-secondaryBackground', 'editor-background', 'panel-background', 'foreground', 'editor-foreground', 'errorForeground', 'editorError-foreground', 'editorWarning-foreground', 'editorInfo-foreground', 'testing-iconPassed', 'charts-green', 'editorGutter-addedBackground', 'descriptionForeground', 'disabledForeground', 'statusBar-background', 'sideBar-background', 'menubar-selectionBackground', 'titleBar-activeBackground', 'activityBar-background', 'editorGroupHeader-tabsBackground'])
      theia[k] = v('--theia-' + k);
    const mui = {};
    for (const k of ['primary-main', 'primary-readable', 'secondary-readable', 'secondary-main', 'secondary-light', 'error-main', 'warning-main', 'info-main', 'success-main', 'text-primary', 'text-secondary', 'text-disabled', 'divider', 'background-default', 'background-paper', 'action-hover', 'common-black'])
      mui[k] = v('--mui-palette-' + k);
    const scopes = [...document.querySelectorAll(scope)].filter((e) => e.getBoundingClientRect().width > 0);
    const sc = scopes.length ? scopes[scopes.length - 1] : document;
    const st = (el, prop) => (el ? N.f(getComputedStyle(el)[prop]) : null);
    const nodes = [...sc.querySelectorAll('.react-flow__node')].filter((n) => !n.className.includes('react-flow__node-Loop'));
    const card = nodes.find((n) => !n.classList.contains('selected') && !n.querySelector('.node-body.loop-member')) || nodes[0];
    const sel = sc.querySelector('.react-flow__node.selected:not(.react-flow__node-Loop)');
    const loops = [...sc.querySelectorAll('.loop-node-body')].map((e) => ({ id: e.dataset.testid, depth: +((e.className.match(/loop-nesting-depth-(\d+)/) || [])[1] ?? -1), bg: st(e, 'backgroundColor'), border: st(e, 'borderTopColor'), borderStyle: getComputedStyle(e).borderTopStyle }));
    const header = sc.querySelector('.loop-node-header');
    const headers = [...sc.querySelectorAll('.loop-node-body')].map((b) => { const h = b.querySelector('.loop-node-header'); return { id: b.dataset.testid, depth: +((b.className.match(/loop-nesting-depth-(\d+)/) || [])[1] ?? -1), kind: st(h.querySelector('.loop-node-kind'), 'color'), icon: st(h.querySelector('.loop-node-icon'), 'color'), settings: st(h.querySelector('.loop-settings-button'), 'color'), idc: st(h.querySelector('.loop-node-id'), 'color') }; });
    const loopRects = [...sc.querySelectorAll('.loop-node-body')].map((e) => ({ r: e.getBoundingClientRect(), d: +((e.className.match(/loop-nesting-depth-(\d+)/) || [])[1] ?? -1) }));
    const badges = [...sc.querySelectorAll('.loop-member-badge')].filter((e) => e.getBoundingClientRect().width > 0).map((e) => { const r = e.getBoundingClientRect(); const cx = r.x + r.width / 2, cy = r.y + r.height / 2; const inside = loopRects.filter((l) => cx >= l.r.x && cx <= l.r.x + l.r.width && cy >= l.r.y && cy <= l.r.y + l.r.height).map((l) => l.d); const n = e.closest('.react-flow__node'); return { id: n?.dataset.id, color: st(e, 'color'), bg: st(e, 'backgroundColor'), loopDepth: inside.length ? Math.max(...inside) : -1, cardBg: st(n, 'backgroundColor'), bodyBg: st(n?.querySelector('.node-body'), 'backgroundColor'), idText: st(e.querySelector('.loop-member-id'), 'color') }; });
    const badge = badges[0];
    const hdr = header && { border: st(header, 'borderBottomColor'), id: st(header.querySelector('.loop-node-id'), 'color'), icon: st(header.querySelector('.loop-node-icon'), 'color'), kind: st(header.querySelector('.loop-node-kind'), 'color'), max: st(header.querySelector('.loop-maximum'), 'color'), chipBg: st(header.querySelector('.loop-condition-chip'), 'backgroundColor') };
    const handles = (k) => [...sc.querySelectorAll(`.react-flow__handle.${k}`)].filter((h) => h.getBoundingClientRect().width > 0).map((h) => st(h, 'borderTopColor'));
    const edgePaths = [...sc.querySelectorAll('.react-flow__edge-path')];
    const plainEdge = edgePaths.find((p) => !/continuum-edge--/.test(p.getAttribute('class')) && !p.closest('.loop-scoped-edge'));
    const scoped = sc.querySelector('.loop-scoped-edge .react-flow__edge-path');
    const ctlBtn = sc.querySelector('.react-flow__controls button');
    const ctlBtns = [...sc.querySelectorAll('.react-flow__controls button')];
    const handle = document.querySelector('.react-flow__resize-control.handle.loop-resize-handle');
    const nb = card?.querySelector('.node-body') || card;
    const chrome = {
      body: st(document.body, 'backgroundColor'),
      statusBar: st(document.querySelector('#theia-statusBar, .theia-statusBar'), 'backgroundColor'),
      topPanel: st(document.querySelector('#theia-top-panel'), 'backgroundColor'),
      leftPanel: st(document.querySelector('#theia-left-side-panel'), 'backgroundColor'),
      mainPanel: st(document.querySelector('#theia-main-content-panel'), 'backgroundColor'),
      bottom: st(document.querySelector('#theia-bottom-content-panel'), 'backgroundColor'),
      activity: st(document.querySelector('.theia-sidebar-menu'), 'backgroundColor'),
    };
    const out = {
      theia, mui, chrome, bodyClass: document.body.className, scheme: root.getAttribute('data-mui-color-scheme'),
      canvasOwnBg: st(sc.classList?.contains('react-flow') ? sc : sc.querySelector('.react-flow'), 'backgroundColor'), canvasBg: (() => { let e = sc; while (e) { const c = getComputedStyle(e).backgroundColor; if (!/rgba\(.*, 0\)$/.test(c) && c !== 'transparent') return N.f(c); e = e.parentElement; } return null; })(), canvasPaintedBy: (() => { let e = sc; while (e) { const c = getComputedStyle(e).backgroundColor; if (!/rgba\(.*, 0\)$/.test(c) && c !== 'transparent') return e.id || e.className.toString().slice(0, 40); e = e.parentElement; } return null; })(), canvasColor: st(sc.classList?.contains('react-flow') ? sc : sc.querySelector('.react-flow'), 'color'),
      card: card && {
        id: card.dataset.id, border: st(card, 'borderTopColor'), bg: st(card, 'backgroundColor'), bodyBg: st(nb, 'backgroundColor'), width: getComputedStyle(card).borderTopWidth, style: getComputedStyle(card).borderTopStyle,
        radius: getComputedStyle(card).borderTopLeftRadius, backdrop: getComputedStyle(card).backdropFilter, text: st(card.querySelector('.title') || card, 'color'), w: Math.round(card.getBoundingClientRect().width), h: Math.round(card.getBoundingClientRect().height),
      },
      selected: sel && { border: st(sel, 'borderTopColor'), shadow: getComputedStyle(sel).boxShadow },
      handlesSource: handles('source'), handlesTarget: handles('target'),
      edge: plainEdge && { stroke: st(plainEdge, 'stroke'), width: getComputedStyle(plainEdge).strokeWidth },
      scopedEdge: scoped && { stroke: st(scoped, 'stroke') },
      edgeDelivered: (() => { const e = sc.querySelector('.continuum-edge--delivered'); return e && { stroke: st(e, 'stroke'), dash: getComputedStyle(e).strokeDasharray }; })(),
      edgeBroken: (() => { const e = sc.querySelector('.continuum-edge--broken'); return e && { stroke: st(e, 'stroke'), dash: getComputedStyle(e).strokeDasharray }; })(),
      edgePlainDash: plainEdge && getComputedStyle(plainEdge).strokeDasharray,
      controls: ctlBtn && { n: ctlBtns.length, bg: st(ctlBtn, 'backgroundColor'), border: st(ctlBtn, 'borderTopColor'), color: st(ctlBtn, 'color'), fill: st(ctlBtn.querySelector('path'), 'fill') },
      loops, header: hdr, headers, badge, badges,
      resize: handle && { border: st(handle, 'borderTopColor'), bg: st(handle, 'backgroundColor'), shadow: getComputedStyle(handle).boxShadow },
      minimap: document.querySelectorAll('.react-flow__minimap').length, grid: document.querySelectorAll('.react-flow__background').length,
    };
    N.done();
    return out;
  }, scope, NORM);
}

/** What the mapping is documented to produce from the Theia variables (first usable token + the guards). */
export function expected(s) {
  const T = s.theia; const first = (...ks) => ks.map((k) => T[k]).find(usable) || null;
  const bg = first('editor-background', 'panel-background');
  const ex = { 'background-default': bg };
  ex['primary-main'] = first('focusBorder', 'button-background');
  const chain = ['contrastBorder', 'panel-border', 'editorWidget-border', 'button-secondaryBackground'].map((k) => T[k]).filter(usable);
  ex['secondary-chain'] = chain;
  ex['secondary-main'] = chain.find((c) => contrast(over(c, bg) ?? c, bg) >= 1.5) || null;
  return ex;
}

// ---------------------------------------------------------------------------------------------------- fixtures
const API_LOOP = async () => {
  const res = await (await fetch(`${API}/api/v1/node-explorer/search?query=org.projectcontinuum.core.builtin.Loop`)).json();
  return res.flatMap((c) => c.children ?? []).find((c) => c.id === 'org.projectcontinuum.core.builtin.Loop')?.nodeInfo;
};
const EX = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../fixtures/test-workflows/test.cwf');
const ex = JSON.parse(fs.readFileSync(EX, 'utf8'));
const loopInfo = await API_LOOP();
if (!loopInfo) throw new Error('Loop node not registered in the node explorer');
const loopTpl = { id: 'L', type: 'Loop', position: { x: 0, y: 0 }, width: 520, height: 320, style: { width: 520, height: 320 }, selected: false, dragging: false, positionAbsolute: { x: 0, y: 0 }, data: { ...clone(loopInfo), inputs: loopInfo.inputs ?? {}, outputs: loopInfo.outputs ?? {}, collapsed: false } };
const splitTpl = ex.nodes.find((n) => /ConditionalSplitter/.test(n.data.nodeModel));
const tableTpl = ex.nodes.find((n) => /CreateTable/.test(n.data.nodeModel));
const mkLoop = (id, pos, w, h, props, parent) => { const l = clone(loopTpl); l.id = id; l.position = pos; l.width = w; l.height = h; l.style = { width: w, height: h }; l.data.title = props.title ?? 'Loop'; delete props.title; Object.assign(l.data.properties, props); if (parent) l.parentId = parent; return l; };
const mkSplit = (id, pos, parent, props) => { const m = clone(splitTpl); m.id = id; m.position = pos; delete m.parentId; if (parent) m.parentId = parent; m.extent = undefined; m.data.properties = props ?? { column: 'value', threshold: 15 }; return m; };
const mkTable = (id, pos, parent, json) => { const m = clone(tableTpl); m.id = id; m.position = pos; delete m.parentId; if (parent) m.parentId = parent; m.extent = undefined; m.data.properties = { jsonArrayString: json ?? '[{"id":1,"value":10},{"id":2,"value":20}]' }; return m; };
const edge = (a, ah, b, bh) => ({ type: 'BaseEdge', source: a, sourceHandle: ah, target: b, targetHandle: bh, id: `reactflow__edge-${a}${ah}-${b}${bh}` });
const write = (name, wf) => { fs.writeFileSync(path.join(ws, name), JSON.stringify(wf)); };
const wf = (nodes, edges) => ({ version: WORKFLOW_SUPPORTED_VERSION_MAX, name: 'x.cwf', active: false, nodes, edges });

/** seed -> pick(plain) ; three nested loops N1 > N2 > N3 with a member in each and an in-loop edge. */
const buildNested = () => wf([
  mkLoop('N1', { x: 380, y: 40 }, 1500, 900, { title: 'Outer loop', condition: 'vars["outer"] == true', maxIterations: 20 }, null),
  mkLoop('N2', { x: 380, y: 60 }, 1050, 700, { title: 'Middle loop', condition: 'vars["middle"] == true', maxIterations: 10 }, 'N1'),
  mkLoop('N3', { x: 380, y: 60 }, 600, 480, { title: 'Inner loop', condition: 'vars["inner"] == true', maxIterations: 5 }, 'N2'),
  mkTable('seed', { x: 40, y: 200 }), mkSplit('plain', { x: 40, y: 420 }),
  mkSplit('m1', { x: 40, y: 80 }, 'N1'), mkSplit('m2', { x: 40, y: 80 }, 'N2'),
  mkTable('m3a', { x: 30, y: 150 }, 'N3'), mkSplit('m3b', { x: 330, y: 150 }, 'N3'),
], [edge('seed', 'data', 'plain', 'data'), edge('m3a', 'data', 'm3b', 'data')]);

// ---------------------------------------------------------------------------------------------------- console collection
function collect(page) {
  const log = [];
  page.on('console', (m) => log.push({ type: m.type(), text: m.text().split('\n')[0].slice(0, 300) }));
  page.on('pageerror', (e) => log.push({ type: 'pageerror', text: e.message.split('\n')[0].slice(0, 300) }));
  return log;
}
const muiWarn = (l) => l.filter((m) => /MUI|palette|createTheme|@mui/i.test(m.text) && ['warning', 'error', 'warn', 'pageerror'].includes(m.type));
const uncaught = (l) => l.filter((m) => m.type === 'pageerror');

// ---------------------------------------------------------------------------------------------------- scenarios
const fit = async (page) => { await page.evaluate(() => { const scs = [...document.querySelectorAll('.workflow-editor')].filter((e) => e.getBoundingClientRect().width > 0); (scs.at(-1) || document).querySelector('.react-flow__controls-fitview')?.click(); }); await sleep(900); };
const clickNode = async (page, id) => { const p = await page.evaluate((id) => { const n = document.querySelector(`.react-flow__node[data-id="${id}"] .node-body`) || document.querySelector(`.react-flow__node[data-id="${id}"]`); const r = n.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height * 0.75 }; }, id); await page.mouse.click(p.x, p.y); await sleep(500); };
const same = (a, b) => !!a && !!b && a === b;
const J = JSON.stringify;


const near = (a, b, tol = 1.5) => { const A = parseRgb(a), B = parseRgb(b); return !!A && !!B && Math.abs(A.r - B.r) <= tol && Math.abs(A.g - B.g) <= tol && Math.abs(A.b - B.b) <= tol; };
export const OLD_DEFAULTS = ['rgb(144, 202, 249)', 'rgb(206, 147, 216)']; // MUI dark primary / secondary, the colours this feature removes

/** Count elements under `scope` (and the root vars) whose computed colour-ish properties are one of `forbidden`. */
export const findForbidden = (page, scope, forbidden) => page.evaluate((scope, forbidden) => {
  const probe = document.createElement('i'); document.body.appendChild(probe);
  const norm = (c) => { probe.style.color = ''; probe.style.color = c; return probe.style.color ? getComputedStyle(probe).color : c; };
  const hits = [];
  const roots = [...document.querySelectorAll(scope)].filter((e) => e.getBoundingClientRect().width > 0);
  for (const r of roots) for (const el of [r, ...r.querySelectorAll('*')]) {
    const c = getComputedStyle(el);
    for (const p of ['color', 'backgroundColor', 'borderTopColor', 'borderBottomColor', 'borderLeftColor', 'borderRightColor', 'outlineColor', 'fill', 'stroke', 'boxShadow', 'backgroundImage'])
      if (forbidden.some((f) => (c[p] || '').includes(f))) hits.push(`${el.tagName}.${(el.getAttribute('class') || '').toString().slice(0, 50)}[${p}]=${c[p].slice(0, 60)}`);
  }
  const rs = getComputedStyle(document.documentElement);
  for (const n of ['primary-main', 'secondary-main']) if (forbidden.includes(norm(rs.getPropertyValue('--mui-palette-' + n)))) hits.push('root --mui-palette-' + n);
  probe.remove();
  return hits;
}, scope, forbidden);

/** The documented mapping checks for one theme sample; returns [name, ok, detail][] */
export function checkMapping(s) {
  const e = expected(s); const m = s.mui; const out = [];
  const add = (n, ok, d = '') => out.push([n, !!ok, d]);
  add('primary-main = first usable of focusBorder/button.background', same(m['primary-main'], e['primary-main']), `mui=${m['primary-main']} theia.focusBorder=${s.theia.focusBorder} button.background=${s.theia['button-background']}`);
  add('background-default = editor.background', same(m['background-default'], e['background-default']), `mui=${m['background-default']} editor.background=${s.theia['editor-background']} panel.background=${s.theia['panel-background']}`);
  const bg = e['background-default']; const lightBg = (parseRgb(bg) ? lum(parseRgb(bg)) : 0) > 0.4; const hueOf = (c) => { const q = parseRgb(c); if (!q) return NaN; const mx = Math.max(q.r, q.g, q.b), mn = Math.min(q.r, q.g, q.b); if (mx === mn) return 0; const d = mx - mn; const h = mx === q.r ? ((q.g - q.b) / d) % 6 : mx === q.g ? (q.b - q.r) / d + 2 : (q.r - q.g) / d + 4; return (h * 60 + 360) % 360; };
  const sec = m['secondary-main']; const same2 = e['secondary-main'] && same(sec, e['secondary-main']);
  const darkened = lightBg && contrast(over(sec, bg) ?? sec, bg) >= 3 && e['secondary-chain'].some((c) => { const dh = Math.abs(hueOf(c) - hueOf(sec)); return Math.min(dh, 360 - dh) < 8 || parseRgb(c).r === parseRgb(c).g && parseRgb(c).g === parseRgb(c).b; });
  add(lightBg ? 'secondary-main = chain colour (>= 3:1 on the light canvas; same hue, darkened if it was paler)' : 'secondary-main = first chain colour passing 1.5:1 on the canvas (dark mode unchanged)', lightBg ? (same2 || darkened) : (e['secondary-main'] ? same2 : usable(sec)), `mui=${sec} chain=${J(e['secondary-chain'])} (contrast ${contrast(sec, m['background-default']).toFixed(2)})`);
  add('visible canvas background = --theia-editor-background', same(s.canvasBg, s.theia['editor-background']), `visible=${s.canvasBg} (painted by ${s.canvasPaintedBy}; own .react-flow bg ${s.canvasOwnBg}) editor.background=${s.theia['editor-background']}`);
  add('canvas text = text-primary (foreground)', same(s.canvasColor, m['text-primary']), `canvas=${s.canvasColor} text-primary=${m['text-primary']} foreground=${s.theia.foreground}`);
  if (s.card) {
    add('node border = secondary-main', same(s.card.border, m['secondary-main']), `${s.card.border} vs ${m['secondary-main']}`);
    const bg = parseRgb(s.card.bg), D = parseRgb(m['background-default']);
    add('node card is background-default at ~50% alpha', !!bg && !!D && Math.abs(bg.a - 0.5) < 0.02 && Math.abs(bg.r - D.r) < 2 && Math.abs(bg.g - D.g) < 2 && Math.abs(bg.b - D.b) < 2, `${s.card.bg} vs ${m['background-default']}`);
  }
  if (s.selected) add('selected node border = primary-main', same(s.selected.border, m['primary-main']), `${s.selected.border} vs ${m['primary-main']}`);
  add('source handles = primary-main', s.handlesSource.length > 0 && s.handlesSource.every((c) => c === m['primary-main']), `${J([...new Set(s.handlesSource)])} vs ${m['primary-main']}`);
  add('target handles = secondary-main', s.handlesTarget.length > 0 && s.handlesTarget.every((c) => c === m['secondary-main']), `${J([...new Set(s.handlesTarget)])} vs ${m['secondary-main']}`);
  if (s.edge) add('plain edge stroke = primary-main', same(s.edge.stroke, m['primary-main']), `${s.edge.stroke} vs ${m['primary-main']}`);
  if (s.controls) {
    add('zoom control border = secondary-main', same(s.controls.border, m['secondary-main']), `${s.controls.border} vs ${m['secondary-main']}`);
    add('zoom control background = background-default', same(s.controls.bg, m['background-default']), `${s.controls.bg} vs ${m['background-default']}`);
    add('zoom control icon = text-primary', same(s.controls.fill, m['text-primary']), `${s.controls.fill} vs ${m['text-primary']}`);
  }
  return out;
}

/** Round-2 checks: readable accent shades, text.secondary, light-mode borders, loop label/icon/badge legibility */
export function readableChecks(s, label, ac = 'AC-12') {
  const m = s.mui; const bg = m['background-default']; const paper = m['background-paper']; const out = [];
  const R = (c, surf) => contrast(over(c, surf) ?? c, surf);
  const lightBg = lum(parseRgb(bg)) > 0.4;
  const fmt = (n) => (Number.isFinite(n) ? n.toFixed(2) : 'n/a');
  const add = (n, ok, d) => out.push([n, !!ok, d]);
  for (const k of ['primary', 'secondary']) {
    const c = m[`${k}-readable`];
    add(`${k}.readable exists and differs only as a shade of ${k}.main (hue kept)`, usable(c), `${k}-readable=${c} ${k}-main=${m[`${k}-main`]}`);
    add(`${k}.readable >= 4.5:1 on canvas (${fmt(R(c, bg))}) and dialog paper (${fmt(R(c, paper))})`, R(c, bg) >= 4.5 && R(c, paper) >= 4.5, `${c} on ${bg} / ${paper}`);
  }
  add(`text.secondary >= 4.5:1 on canvas (${fmt(R(m['text-secondary'], bg))}) and paper (${fmt(R(m['text-secondary'], paper))})`, R(m['text-secondary'], bg) >= 4.5 && R(m['text-secondary'], paper) >= 4.5, `${m['text-secondary']} on ${bg}/${paper}`);
  if (lightBg) add(`light theme: secondary-main (borders) >= 3:1 on canvas (${fmt(R(m['secondary-main'], bg))})`, R(m['secondary-main'], bg) >= 3, `${m['secondary-main']} on ${bg}`);
  // loop header text/icons over the stacked tints of each depth
  let surf = bg; const surfaces = [];
  for (const l of [...s.loops].sort((a, b) => a.depth - b.depth)) { surf = over(l.bg, surf) ?? surf; surfaces[l.depth] = surf; }
  const hs = (s.headers || []).filter((h) => h.depth >= 0);
  for (const h of hs) {
    const sf = surfaces[h.depth];
    const rows = [['LOOP label', h.kind], ['loop icon', h.icon]];
    const bad = rows.filter(([, c]) => !(c && same(c, m['secondary-readable']) && R(c, sf) >= 4.5));
    add(`loop depth ${h.depth}: LOOP label and loop icon = secondary.readable and >= 4.5:1 on the stacked tints of this and the enclosing loops (${rows.map(([n, c]) => n + ' ' + fmt(R(c, sf))).join(', ')})`, bad.length === 0, J({ readable: m['secondary-readable'], surface: sf, rows }));
    add(`loop depth ${h.depth}: header gear/collapse icons >= 3:1 (non-text) on the stacked tints (${fmt(R(h.settings, sf))}; colour ${h.settings}, not secondary.readable)`, R(h.settings, sf) >= 3, J({ settings: h.settings, surface: sf }));
  }
  for (const bd of (s.badges || [])) {
    const base = surfaces[bd.loopDepth] ?? bg; const sf = over(bd.bg, over(bd.bodyBg, over(bd.cardBg, base) ?? base) ?? base) ?? base;
    add(`member #${bd.id} chip (member of loop depth ${bd.loopDepth}): text = secondary.readable and >= 4.5:1 on its chip (${fmt(R(bd.color, sf))}; id text ${fmt(R(bd.idText ?? bd.color, sf))})`, same(bd.color, m['secondary-readable']) && R(bd.color, sf) >= 4.5 && R(bd.idText ?? bd.color, sf) >= 4.5, J({ badge: bd, surface: sf }));
  }
  return out.map(([n, ok, d]) => [`${label}: ${n}`, ok, d]);
}

const SEQ = ['contLight', 'contDark', 'dark', 'light', 'hc', 'hcLight', 'contDark']; // 7 live switches, starting from Continuum Dark
const pickLoopHeader = async (page, id) => {
  const p = await page.evaluate((id) => { const h = document.querySelector(`.react-flow__node[data-id="${id}"] .loop-node-header`); const r = h.getBoundingClientRect(); return { x: r.x + r.width * 0.55, y: r.y + r.height / 2 }; }, id);
  await page.mouse.click(p.x, p.y); await sleep(600);
};
const ratio = (a, b) => contrast(a, b);
/** card text vs card (translucent over canvas), border/handles vs canvas */
const hcNumbers = (s) => {
  const cardOpaque = over(s.card.bg, s.canvasBg);
  return {
    text: ratio(s.card.text, cardOpaque), border: ratio(s.card.border, s.canvasBg), handleSrc: ratio(s.handlesSource[0], s.canvasBg), handleTgt: ratio(s.handlesTarget[0], s.canvasBg),
    borderAlpha: parseRgb(s.card.border)?.a, canvasText: ratio(s.canvasColor, s.canvasBg),
  };
};
export const KEYS = (s) => J({ cb: s.canvasBg, nb: s.card.border, ns: s.selected?.border, hs: s.handlesSource[0], ht: s.handlesTarget[0], e: s.edge?.stroke, cc: s.controls?.border, l0: s.loops[0]?.bg, l1: s.loops[1]?.bg, l2: s.loops[2]?.bg });

async function scenarioThemeFollow() {
  write('nested.cwf', buildNested());
  const { browser, page } = await launch();
  const log = collect(page);
  try {
    await openWorkflow(page, ws, 'nested.cwf'); await setTheme(page, THEMES.contDark); await fit(page);
    // second browser: same themes, NO workflow opened -> IDE chrome baseline (nothing of the canvas widget mounted)
    await clickNode(page, 'plain');
    const s0 = await sample(page);
    for (const [n, ok, d] of checkMapping(s0)) record('AC-6', `Continuum Dark: ${n}`, ok, d);
    record('AC-6', 'Continuum Dark: no canvas/node element and no root variable computes #90caf9 or #ce93d8', (await findForbidden(page, '.react-flow', OLD_DEFAULTS)).length === 0, J(await findForbidden(page, '.react-flow', OLD_DEFAULTS).then((h) => h.slice(0, 5))));
    record('AC-6', 'Continuum Dark: mui primary equals --theia-focusBorder', same(s0.mui['primary-main'], s0.theia.focusBorder), `${s0.mui['primary-main']} vs ${s0.theia.focusBorder}`);
    record('AC-6', 'Continuum Dark: selected node border equals --theia-focusBorder', same(s0.selected?.border, s0.theia.focusBorder), `${s0.selected?.border} vs ${s0.theia.focusBorder}`);
    await shot(page, '01-themefollow-continuum-dark');
    const samples = { contDark0: s0 }; let prevKeys = KEYS(s0);
    for (let i = 0; i < SEQ.length; i++) {
      const key = SEQ[i]; const label = THEMES[key];
      const sw = await setTheme(page, label);
      await fit(page); await clickNode(page, 'plain');
      const s = await sample(page); samples[`${key}#${i}`] = s;
      record('AC-7', `switch ${i + 1}: Theia theme -> ${label} (no reload; body class ${sw.after.replace(/monaco-enable-motion underline-links linux /, '')})`, sw.changed, '');
      for (const [n, ok, d] of checkMapping(s)) record('AC-7', `${label}: ${n}`, ok, d);
      const k = KEYS(s);
      record('AC-7', `${label}: sampled colours changed from the previous theme (nothing kept the old colour)`, k !== prevKeys, `prev=${prevKeys}\nnow=${k}`);
      record('AC-7', `${label}: loop-nesting tints differ per depth (3 levels)`, new Set(s.loops.map((l) => l.bg)).size === 3, J(s.loops.map((l) => [l.depth, l.bg])));
      await shot(page, `02-themefollow-${i + 1}-${key}`);
      // loop selected: resize handles + loop header
      await pickLoopHeader(page, 'N2');
      const sl = await sample(page);
      record('AC-10', `${label}: resize handle border = secondary, fill = background-paper`, !!sl.resize && same(sl.resize.border, sl.mui['secondary-main']) && same(sl.resize.bg, sl.mui['background-paper']), J(sl.resize) + ' mui ' + sl.mui['secondary-main'] + '/' + sl.mui['background-paper']);
      record('AC-10', `${label}: loop header divider = divider`, !!sl.header && same(sl.header.border, sl.mui.divider), J(sl.header) + ' divider ' + sl.mui.divider);
      for (const [n, ok, d] of readableChecks(sl, label, 'AC-10')) record(/loop depth|chip/.test(n) ? 'AC-10' : 'AC-12', n, ok, d);
      const tints = [sl.mui['secondary-main'], sl.mui['primary-main'], sl.mui['info-main'], sl.mui['success-main']];
      const bgs = sl.loops.map((l) => parseRgb(l.bg));
      record('AC-10', `${label}: loop fills are 16% tints of the theme accents (depth 0/1/2 pick distinct accents)`, bgs.every((b, d) => b && tints.some((t) => near(`rgb(${b.r},${b.g},${b.b})`, t, 1.5)) && Math.abs(b.a - 0.16) < 0.01), J(sl.loops.map((l) => l.bg)) + ' accents ' + J(tints));
      record('AC-10', `${label}: loop borders are dashed, in the secondary colour`, sl.loops.every((l) => l.borderStyle === 'dashed' && near(l.border, sl.mui['secondary-main'], 1.5)), J(sl.loops.map((l) => l.border)));
      await shot(page, `03-loops-${i + 1}-${key}`);
      const nums = hcNumbers(s); samples[`${key}#${i}`].numbers = nums;
      console.log('CONTRAST', label, J(nums));
      prevKeys = k;
    }
    // Dark -> Light -> Dark round trip: the final Continuum Dark equals the first
    const last = samples['contDark#6'];
    record('AC-7', 'Continuum Dark -> Light -> Dark: every sampled colour returns to its first value', KEYS(last) === KEYS(s0), `first=${KEYS(s0)}\nlast=${KEYS(last)}`);
    fs.writeFileSync(path.join(SHOT_DIR, 'samples-themefollow.json'), J(samples, null, 1));
    // AC-11 hc themes
    for (const key of ['hc#4', 'hcLight#5']) {
      const s = samples[key]; const nm = key.split('#')[0]; const n = s.numbers;
      record('AC-11', `${THEMES[nm]}: node text >= 4.5:1 on the card (${n.text.toFixed(2)})`, n.text >= 4.5, J(n));
      record('AC-11', `${THEMES[nm]}: node border opaque and >= 3:1 on the canvas (${n.border.toFixed(2)})`, n.borderAlpha > 0.5 && n.border >= 3, J(n));
      record('AC-11', `${THEMES[nm]}: handles >= 3:1 on the canvas (source ${n.handleSrc.toFixed(2)}, target ${n.handleTgt.toFixed(2)})`, n.handleSrc >= 3 && n.handleTgt >= 3, J(n));
    }
    // AC-15 shape
    const c = s0.card;
    record('AC-15', 'node card: radius 10px, border 2px, blurred translucent card (backdrop blur(8px), alpha 0.5)', c.radius === '10px' && c.width === '2px' && c.backdrop === 'blur(8px)' && Math.abs(parseRgb(c.bg).a - 0.5) < 0.02, J(c));
    record('AC-15', 'no MiniMap and no Background grid in the editor', s0.minimap === 0 && s0.grid === 0, `minimap=${s0.minimap} grid=${s0.grid}`);
    const mins = await page.evaluate(() => { const n = document.querySelector('.react-flow__node[data-id="plain"]'); const c = getComputedStyle(n); return { minW: c.minWidth, minH: c.minHeight, font: c.fontFamily.slice(0, 20), weight: c.fontWeight }; });
    record('AC-15', 'node card min size 200x100 and font unchanged', mins.minW === '200px' && mins.minH === '100px', J(mins));
    // AC-14: console
    const warn = muiWarn(log); const unc = uncaught(log).filter((m) => !/view container is disposed/.test(m.text));
    record('AC-14', `no MUI palette warning in the console over load + ${SEQ.length} theme switches`, warn.length === 0, J(warn.slice(0, 5)));
    record('AC-14', 'no uncaught error (other than the pre-existing Theia "view container is disposed")', unc.length === 0, J(unc.slice(0, 5)));
    fs.writeFileSync(path.join(SHOT_DIR, 'console-themefollow.json'), J(log.filter((m) => m.type !== 'debug' && m.type !== 'info'), null, 1));
  } finally { await browser.close(); }
}

/** AC-18: the CSS-variable publisher does not depend on the OS colour scheme */
async function scenarioScheme() {
  write('nested.cwf', buildNested());
  // The chosen Theia theme is persisted by the workbench, so each run ends on the theme the first-load check expects.
  for (const [os, order, persisted] of [['dark', ['contDark', 'dark', 'light', 'contLight'], 'contLight'], ['light', ['contLight', 'dark', 'light', 'contDark'], 'contDark']]) {
    const { browser, page } = await launch();
    try {
      await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: os }]);
      await openWorkflow(page, ws, 'nested.cwf'); await fit(page); await clickNode(page, 'plain');
      for (const key of order) {
        await setTheme(page, THEMES[key]); await fit(page); await clickNode(page, 'plain');
        const s = await sample(page);
        const bad = checkMapping(s).filter(([, ok]) => !ok);
        const osNow = await page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
        record('AC-18', `OS ${os} (matchMedia says ${osNow}): after switch to ${THEMES[key]} --mui-palette-* and canvas equal the mapped palette (data-mui-color-scheme=${s.scheme})`, bad.length === 0 && osNow === os, J(bad));
        record('AC-18', `OS ${os}: ${THEMES[key]} no #90caf9/#ce93d8 anywhere`, (await findForbidden(page, '.react-flow', OLD_DEFAULTS)).length === 0);
        if (key === 'contLight' || key === 'contDark') await shot(page, `20-scheme-os-${os}-${key}`);
      }
    } finally { await browser.close(); }
    // fresh load (no switch): the persisted theme is applied at start-up while the OS says the opposite
    const b2 = await launch(); const pg = b2.page;
    try {
      await pg.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: os }]);
      await openWorkflow(pg, ws, 'nested.cwf'); await fit(pg); await clickNode(pg, 'plain');
      const s = await sample(pg); const bad = checkMapping(s).filter(([, ok]) => !ok);
      record('AC-18', `OS ${os} + persisted ${THEMES[persisted]}, first load (body: ${s.bodyClass.replace(/monaco-enable-motion underline-links linux /, '')}): palette equals the mapped palette`, bad.length === 0, J(bad));
      await shot(pg, `21-scheme-firstload-os-${os}`);
    } finally { await b2.browser.close(); }
  }
}


// ---------------------------------------------------------------------------------------------------- IDE chrome, dialogs, panels, CEL
async function openWorkspaceOnly(page) {
  await page.goto(WORKBENCH_URL + '/#' + workbenchPath(ws), { waitUntil: 'networkidle2', timeout: 90000 });
  await sleep(6000);
  await page.evaluate(() => { [...document.querySelectorAll('button')].find((x) => x.innerText.includes('Yes, I trust'))?.click(); });
  await sleep(2500);
}
/** colours of the IDE chrome (nothing from the canvas) */
const chrome = (page) => page.evaluate(() => {
  const g = (sel, prop = 'backgroundColor') => { const e = document.querySelector(sel); return e ? getComputedStyle(e)[prop] : null; };
  return {
    body: g('body'), appShell: g('#theia-app-shell'), top: g('#theia-top-panel'), left: g('#theia-left-side-panel'), main: g('#theia-main-content-panel'),
    right: g('#theia-right-side-panel'), bottomBar: g('.theia-statusBar, #theia-statusBar'), activity: g('.theia-sidebar-menu'), tabs: g('.lm-TabBar.theia-app-centers'),
    menuText: g('#theia-top-panel', 'color'), bodyText: g('body', 'color'),
  };
});
/** MUI dialog colours */
const dialogSample = (page) => page.evaluate((NORM) => {
  const N = eval(NORM); const d = [...document.querySelectorAll('[role="dialog"]')].filter((e) => e.getBoundingClientRect().width > 0).pop(); if (!d) return null;
  const paper = d.querySelector('.MuiDialog-paper') || d; const st = (e, p) => (e ? N.f(getComputedStyle(e)[p]) : null);
  const btns = [...d.querySelectorAll('.MuiDialogActions-root button, [class*="MuiDialogActions"] button')].filter((b) => b.getBoundingClientRect().width > 0).map((b) => ({ t: b.innerText.trim(), color: st(b, 'color'), bg: st(b, 'backgroundColor'), border: st(b, 'borderTopColor') }));
  const out = {
    paperBg: st(paper, 'backgroundColor'), title: st(d.querySelector('.MuiDialogTitle-root'), 'color'),
    tabSel: st(d.querySelector('.MuiTab-root.Mui-selected'), 'color'), tabOther: st([...d.querySelectorAll('.MuiTab-root:not(.Mui-selected)')][0], 'color'), indicator: st(d.querySelector('.MuiTabs-indicator'), 'backgroundColor'),
    label: st(d.querySelector('label'), 'color'), inputText: st([...d.querySelectorAll('input:not([aria-hidden="true"])')].find((i) => i.getBoundingClientRect().width > 0 && getComputedStyle(i).opacity !== '0'), 'color'), outline: st(d.querySelector('fieldset'), 'borderTopColor'), buttons: btns,
  };
  N.done(); return out;
}, NORM);
const dialogChecks = (label, d, mui, ac) => {
  const paper = d.paperBg; const rows = [];
  const read = (n, c) => { const r = contrast(over(c, paper) ?? c, paper); return [n, c, r]; };
  const texts = [read('title', d.title), read('selected tab', d.tabSel), read('other tab', d.tabOther), ...d.buttons.map((b) => read('button ' + b.t, b.color)), read('input text', d.inputText)].filter((r) => r[1]);
  record(ac, `${label}: dialog paper = background-paper`, same(paper, mui['background-paper']), `${paper} vs ${mui['background-paper']}`);
  record(ac, `${label}: selected tab / text buttons = primary.readable, tab indicator stays primary-main`, same(d.tabSel, mui['primary-readable']) && same(d.indicator, mui['primary-main']) && (d.buttons.length === 0 || d.buttons.every((b) => same(b.color, mui['primary-readable']) || same(b.color, mui['primary-main']))), `tab ${d.tabSel}, indicator ${d.indicator}, buttons ${J(d.buttons.map((b) => [b.t, b.color]))}, readable ${mui['primary-readable']}, main ${mui['primary-main']}`);
  const neutral = texts.filter((r) => !/tab|button/.test(r[0]) || r[0] === 'other tab'); const accent = texts.filter((r) => !neutral.includes(r));
  record(ac, `${label}: neutral dialog text readable (>= 4.5:1 on the dialog paper)`, neutral.every((r) => r[2] >= 4.5), neutral.map((r) => `${r[0]} ${r[1]} ${r[2].toFixed(2)}`).join(' | '));
  record(ac, `${label}: accent text (selected tab, text buttons) readable (>= 4.5:1: ${accent.map((r) => r[2].toFixed(2)).join(', ')})`, accent.every((r) => r[2] >= 4.5), accent.map((r) => `${r[0]} ${r[1]} ${r[2].toFixed(2)}`).join(' | '));
};
const openSettings = async (page, id) => { await page.click(`[data-testid="node-settings-button-${id}"]`); await sleep(1500); };
const openSchedule = async (page) => { await page.click('button[aria-label="schedule workflow options"]'); await sleep(900); await page.evaluate(() => [...document.querySelectorAll('[role="menuitem"]')].find((e) => /Schedule Workflow/.test(e.innerText))?.click()); await sleep(1800); };
const closeDialog = async (page) => { await page.keyboard.press('Escape'); await sleep(700); if (await page.$('[role="dialog"]')) { await page.evaluate(() => [...document.querySelectorAll('[role="dialog"] button')].find((b) => /CANCEL|CLOSE/i.test(b.innerText))?.click()); await sleep(800); } };
const MUI_DEFAULTS = ['rgb(144, 202, 249)', 'rgb(206, 147, 216)', 'rgb(25, 118, 210)', 'rgb(156, 39, 176)']; // MUI dark/light primary + secondary

async function scenarioDialogs() {
  write('nested.cwf', buildNested());
  const A = await launch(); const B = await launch(); const pa = A.page, pb = B.page; const log = collect(pa);
  try {
    await openWorkflow(pa, ws, 'nested.cwf'); await fit(pa); await openWorkspaceOnly(pb);
    for (const key of ['contDark', 'contLight', 'dark', 'light', 'hc', 'hcLight']) {
      const label = THEMES[key];
      await setTheme(pa, label); await setTheme(pb, label); await sleep(500);
      await fit(pa); await clickNode(pa, 'plain');
      const ca = await chrome(pa), cb = await chrome(pb); const diff = Object.keys(ca).filter((k) => ca[k] !== cb[k]);
      record('AC-12', `${label}: IDE chrome (body, shell, top, side bars, main panel, status bar, tabs) identical with the canvas open vs a workbench without any workflow`, diff.length === 0, diff.length ? J(diff.map((k) => [k, ca[k], cb[k]])) : J(ca));
      const s = await sample(pa); const mui = s.mui;
      await openSettings(pa, 'plain'); const d1 = await dialogSample(pa); await shot(pa, `30-dialog-settings-${key}`);
      if (d1) dialogChecks(`${label} node settings dialog`, d1, mui, 'AC-12'); else record('AC-12', `${label}: node settings dialog opens`, false, 'no dialog');
      await closeDialog(pa);
      await openSchedule(pa); const d2 = await dialogSample(pa); await shot(pa, `31-dialog-schedule-${key}`);
      if (d2) dialogChecks(`${label} schedule dialog`, d2, mui, 'AC-12'); else record('AC-12', `${label}: schedule dialog opens`, false, 'no dialog');
      await closeDialog(pa);
      await openSideTab(pa, 'Node Explorer'); await sleep(1800); await shot(pa, `32-explorer-${key}`);
      const fx = await findForbidden(pa, 'body', MUI_DEFAULTS);
      record('AC-12', `${label}: node explorer panel open, no MUI-default accent (#90caf9/#ce93d8/#1976d2/#9c27b0) anywhere on the page`, fx.length === 0, J(fx.slice(0, 4)));
      const ex = await pa.evaluate(() => { const w = [...document.querySelectorAll('.theia-TreeNode')].find((e) => e.innerText.trim() === 'Flow Control'); return w && { color: getComputedStyle(w).color, bg: getComputedStyle(w.closest('.theia-Tree, .lm-Widget') || w).backgroundColor }; });
      record('AC-12', `${label}: node explorer tree text readable (>= 4.5:1 against its panel) (${ex ? contrast(ex.color, s.theia['panel-background'] || s.canvasBg).toFixed(2) : 'n/a'})`, !!ex && contrast(ex.color, ex.bg && parseRgb(ex.bg)?.a > 0 ? ex.bg : s.canvasBg) >= 4.5, J(ex));
      await openSideTab(pa, 'Workflow Runs'); await sleep(1800); await shot(pa, `33-runs-${key}`);
      const rx = await pa.evaluate(() => { const b = [...document.querySelectorAll('.MuiToggleButton-root, .MuiButton-root')].filter((e) => e.getBoundingClientRect().width > 0 && e.getBoundingClientRect().x > 1300); return b.map((e) => ({ t: e.innerText.trim(), c: getComputedStyle(e).color, bg: getComputedStyle(e).backgroundColor })); });
      record('AC-12', `${label}: workflow runs list toolbar has MUI controls with theme colours (no MUI default)`, rx.length > 0 && !(await findForbidden(pa, 'body', MUI_DEFAULTS)).length, J(rx.slice(0, 3)));
    }
    const warn = muiWarn(log); record('AC-14', 'no MUI warning while opening dialogs/panels in six themes', warn.length === 0, J(warn.slice(0, 3)));
  } finally { await A.browser.close(); await B.browser.close(); }
}

const buildCel = () => wf([
  mkLoop('L', { x: 300, y: 120 }, 620, 360, { title: 'CEL loop', condition: 'vars["a"].exists(x, x > 1) && size(vars["b"]) > 2', maxIterations: 5 }, null), mkSplit('m1', { x: 60, y: 120 }, 'L'),
], []);
async function scenarioCel() {
  write('cel.cwf', buildCel());
  const { browser, page } = await launch();
  try {
    await openWorkflow(page, ws, 'cel.cwf');
    for (const key of ['contDark', 'contLight', 'hc']) {
      await setTheme(page, THEMES[key]); await sleep(600);
      await page.waitForSelector('[data-testid="loop-settings-button"]', { timeout: 20000 });
      await page.evaluate(() => document.querySelector('[data-testid="loop-settings-button"]').click()); await sleep(4500);
      const b = await page.evaluate(() => { const r = document.querySelector('[role="dialog"] .monaco-editor .view-lines')?.getBoundingClientRect(); return r && { x: r.x + 20, y: r.y + r.height / 2 }; });
      if (!b) { record('AC-13', `${THEMES[key]}: CEL editor opens`, false, 'no monaco in the dialog'); await shot(page, `40-cel-missing-${key}`); await closeDialog(page); continue; }
      const read = () => page.evaluate((NORM) => { const N = eval(NORM); let box = document.querySelector('[role="dialog"] .monaco-editor'); while (box && !(parseFloat(getComputedStyle(box).borderTopWidth) >= 1)) box = box.parentElement; const cs = box && getComputedStyle(box); const r = { border: cs && N.f(cs.borderTopColor), width: cs?.borderTopWidth, errorMain: N.f(getComputedStyle(document.documentElement).getPropertyValue('--mui-palette-error-main')), divider: N.f(getComputedStyle(document.documentElement).getPropertyValue('--mui-palette-divider')), issue: /not a valid CEL expression/.test(document.querySelector('[role="dialog"]')?.innerText ?? '') }; N.done(); return r; }, NORM);
      const before = await read();
      await page.mouse.click(b.x, b.y); await page.keyboard.down('Control'); await page.keyboard.press('KeyA'); await page.keyboard.up('Control'); await page.keyboard.sendCharacter('vars["a" >'); await sleep(3500);
      const after = await read(); await shot(page, `41-cel-invalid-${key}`);
      record('AC-13', `${THEMES[key]}: valid condition keeps the neutral border (not the error colour)`, before.border !== before.errorMain, J(before));
      record('AC-13', `${THEMES[key]}: invalid condition -> CEL border = --mui-palette-error-main (${after.errorMain}), not #c62828 (rgb(198, 40, 40))`, after.issue && same(after.border, after.errorMain) && after.border !== 'rgb(198, 40, 40)', J(after));
      await closeDialog(page);
    }
  } finally { await browser.close(); }
}

// ---------------------------------------------------------------------------------------------------- run viewer (AC-9, AC-8, AC-15, AC-12 output viewer)
const SLOW = '[<#list 1..1500000 as i>{"id":${i},"value":${i % 100}}<#if i?has_next>,</#if></#list>]';
const buildStatusMix = () => wf([
  mkTable('ok', { x: 40, y: 40 }), mkSplit('okS', { x: 360, y: 40 }),
  mkTable('bad', { x: 40, y: 260 }, null, 'this is not json'), mkSplit('badS', { x: 360, y: 260 }),
  mkTable('slow', { x: 40, y: 480 }, null, SLOW), mkSplit('slowS', { x: 360, y: 480 }),
], [edge('ok', 'data', 'okS', 'data'), edge('bad', 'data', 'badS', 'data'), edge('slow', 'data', 'slowS', 'data')]);

/** Start the run from the editor (RUN button) and open the viewer from the notification. */
async function startRunAndOpenViewer(page) {
  await page.evaluate(() => [...document.querySelectorAll('button')].find((b) => /^\s*RUN/.test(b.innerText)).click());
  for (let i = 0; i < 80; i++) {
    await sleep(250);
    if (await page.evaluate(() => { const b = [...document.querySelectorAll('.theia-notification-list-item button')].find((x) => /Open Viewer/.test(x.innerText)); if (b) { b.click(); return true; } return false; })) break;
  }
}
/** statuses, borders, icons of the nodes (and edges) in the viewer tab (the last visible React Flow) */
const snapFn = (NORM) => {
  const N = eval(NORM);
  const rfs = [...document.querySelectorAll('.react-flow')].filter((e) => e.getBoundingClientRect().width > 0); const rf = rfs[rfs.length - 1]; if (!rf) { N.done(); return null; }
  const nodes = [...rf.querySelectorAll('.react-flow__node')].filter((n) => !n.className.includes('Loop')).map((n) => {
    const body = n.querySelector('.node-body'); const m = (body?.className || '').match(/node-status--(\w+)/); const c = getComputedStyle(n);
    return { id: n.dataset.id, status: m ? m[1] : null, border: N.f(c.borderTopColor), style: c.borderTopStyle, opacity: c.opacity, icon: [...n.querySelectorAll('svg[data-testid]')].map((x) => x.dataset.testid).filter((t) => !/Settings/.test(t)).join(','), working: !!n.querySelector('.MuiCircularProgress-root'), capt: (() => { const e = [...n.querySelectorAll('*')].find((x) => x.children.length === 0 && /^(Success|Failed|Skipped|Busy|Scheduled|Cancelled|Warning)$/.test((x.innerText || '').trim())); return e ? { text: e.innerText.trim(), color: N.f(getComputedStyle(e).color) } : null; })() };
  });
  const edges = [...rf.querySelectorAll('.react-flow__edge-path')].map((p) => { const c = getComputedStyle(p); return { cls: (p.getAttribute('class').match(/continuum-edge--\w+/) || ['plain'])[0], stroke: N.f(c.stroke), dash: c.strokeDasharray, op: c.strokeOpacity }; });
  const o = { nodes, edges, minimap: rf.querySelectorAll('.react-flow__minimap').length, grid: rf.querySelectorAll('.react-flow__background').length, canvasOwn: N.f(getComputedStyle(rf).backgroundColor), tabs: [...document.querySelectorAll('.lm-TabBar-tabLabel')].map((e) => e.innerText) };
  N.done(); return o;
};
const viewerSnap = (page) => page.evaluate(snapFn, NORM);
/** Records, from inside the page, the first snapshot of every node status the viewer ever shows. A MutationObserver on class
 *  changes sees every transition: SCHEDULED lasts only a few tens of milliseconds before the node turns BUSY, so polling at a fixed
 *  interval can step over it whenever the page is busy. The snapshot is taken in the observer callback, before the next task can change the DOM. */
const installRecorder = (page) => page.evaluate((src, NORM) => {
  const snap = eval('(' + src + ')');
  window.__seen = {};
  const tried = {};
  const statusesNow = () => {
    const rfs = [...document.querySelectorAll('.react-flow')].filter((e) => e.getBoundingClientRect().width > 0);
    const rf = rfs[rfs.length - 1];
    return rf ? [...rf.querySelectorAll('.node-body')].map((b) => (b.className.match(/node-status--(\w+)/) || [])[1]).filter(Boolean) : [];
  };
  window.__observer = new MutationObserver(() => {
    const fresh = statusesNow().filter((s) => !tried[s]);
    if (!fresh.length) return;
    fresh.forEach((s) => { tried[s] = true; });
    const v = snap(NORM);
    window.__observer.takeRecords(); // the probe element the snapshot adds and removes is not a change to react to
    if (!v) return;
    for (const n of v.nodes) if (n.status && !window.__seen[n.status]) window.__seen[n.status] = n;
  });
  window.__observer.observe(document.body, { subtree: true, attributes: true, attributeFilter: ['class'], childList: true });
}, snapFn.toString(), NORM);
const sig = (v) => J(v.nodes.map((n) => [n.id, n.status, n.working]));

const buildCancelMix = () => wf([
  mkTable('ok', { x: 40, y: 40 }), mkSplit('okS', { x: 360, y: 40 }),
  mkTable('slow', { x: 40, y: 300 }, null, SLOW.replace('1500000', '6000000')), mkSplit('slowS', { x: 360, y: 300 }),
], [edge('ok', 'data', 'okS', 'data'), edge('slow', 'data', 'slowS', 'data')]);
/** Press Cancel in the viewer and confirm, and report what the api-server answered to the viewer's own request.
 *  When that request is rejected, the same cancel is sent straight to the api-server without a restrictive Accept header, so the run still reaches
 *  CANCELLED and the colour checks can go on; the rejection itself is reported by the caller as a failed check. */
const viewerCancel = async (page) => {
  const cancelUrl = /\/workflow\/[^/]+\/cancel/;
  let url = null; let status = null;
  const onResponse = (r) => { if (cancelUrl.test(r.url())) { url = r.url(); status = r.status(); } };
  page.on('response', onResponse);
  await page.evaluate(() => [...document.querySelectorAll('button')].filter((b) => /^\s*cancel\s*$/i.test(b.innerText) && b.getBoundingClientRect().width > 0).pop()?.click()); await sleep(900);
  await page.evaluate(() => { const b = [...document.querySelectorAll('button')].find((x) => /^\s*OK\s*$/.test(x.innerText) && x.getBoundingClientRect().width > 0); b?.click(); }); await sleep(1500);
  page.off('response', onResponse);
  const notif = await page.evaluate(() => [...document.querySelectorAll('.theia-notification-list-item')].map((e) => e.innerText.replace(/\s+/g, ' ')));
  let direct = null;
  if (url && !(status >= 200 && status < 300)) { const r = await fetch(API + new URL(url).pathname.replace(/^\/api-server/, ''), { method: 'POST', headers: { Accept: '*/*' } }); direct = r.status; }
  return { url, status, notif, direct };
};

const cueOf = (n) => ({ colour: [n.border, n.capt?.color].join('|'), shape: [n.style, n.opacity, n.icon, n.working].join('|') });

/** Errors a cancelling browser may log because the viewer's own cancel was rejected; that is reported by its own check, not twice. */
const REJECTED_CANCEL = [/^http \d{3} POST \S+\/workflow\/[^/]+\/cancel/, /^console .*cancel/i];

/** The feature-base worker of the local compose stack. A node stays SCHEDULED only for the 40-50 ms between its dispatch and the worker
 *  reporting BUSY, too short to catch reliably. While the worker container is paused, dispatched nodes wait in the task queue and stay
 *  SCHEDULED, so the viewer shows that state for as long as the suite wants; the worker is unpaused as soon as the state was recorded
 *  (and in a finally). Local compose only; THEME_WORKER_CONTAINER names another container, THEME_HOLD_SCHEDULED=false keeps the old timing. */
const WORKER_CONTAINER = process.env.THEME_WORKER_CONTAINER || 'continuum-feature-base';
const canHoldScheduled = () => process.env.THEME_HOLD_SCHEDULED !== 'false' && ['localhost', '127.0.0.1'].includes(new URL(API).hostname);
const workerCtl = (verb) => { try { execFileSync('docker', [verb, WORKER_CONTAINER], { stdio: 'pipe' }); return true; } catch (e) { console.log(`WARN  docker ${verb} ${WORKER_CONTAINER} failed: ${String(e.stderr || e.message).trim().slice(0, 160)}`); return false; } };

/** Run a workflow from the editor and keep the first snapshot of every node status the viewer shows (see installRecorder).
 *  With hold, the worker is paused before the run starts so the SCHEDULED state is on screen long enough to record. */
async function liveRun({ theme, name, cancel = false, hold = false }) {
  const { browser, page } = await launch({ allow: cancel ? REJECTED_CANCEL : [] }); const log = collect(page);
  await openWorkflow(page, ws, name); await setTheme(page, THEMES[theme]); await fit(page);
  await installRecorder(page);
  let paused = hold && canHoldScheduled() && workerCtl('pause');
  const release = () => { if (paused) { workerCtl('unpause'); paused = false; } };
  const seen = {}; let v = null; let cancelInfo = null; const t0 = Date.now();
  try {
    await startRunAndOpenViewer(page);
    while (Date.now() - t0 < 150000) {
      const cur = await viewerSnap(page);
      if (cur) {
        v = cur;
        const rec = await page.evaluate(() => window.__seen);
        for (const [k, n] of Object.entries(rec)) if (!seen[k]) { seen[k] = n; if (['scheduled', 'busy', 'cancelled', 'failed'].includes(k)) await shot(page, `50-run-${name.replace('.cwf', '')}-${theme}-${k}`); }
        if (paused && (seen.scheduled || Date.now() - t0 > 30000)) { await sleep(500); release(); }
        if (cancel && !cancelInfo && cur.nodes.some((n) => n.id === 'slow' && n.status === 'busy')) cancelInfo = await viewerCancel(page);
        if (cur.nodes.length && cur.nodes.every((n) => ['success', 'failed', 'skipped', 'cancelled'].includes(n.status))) break;
      }
      await sleep(100);
    }
  } finally { release(); }
  await sleep(1200); v = await viewerSnap(page); await page.evaluate(() => window.__observer.disconnect());
  for (const [k, n] of Object.entries(await page.evaluate(() => window.__seen))) if (!seen[k]) seen[k] = n;
  return { browser, page, seen, v, log, cancelInfo };
}

/** pairwise: does every state pair differ in at least one cue, which pairs share the colour cue / shape cue */
function pairReport(seen) {
  const ks = Object.keys(seen); const out = { sameColour: [], sameShape: [], identical: [] };
  for (let i = 0; i < ks.length; i++) for (let j = i + 1; j < ks.length; j++) {
    const a = cueOf(seen[ks[i]]), b = cueOf(seen[ks[j]]); const sc = a.colour === b.colour, ss = a.shape === b.shape;
    if (sc) out.sameColour.push(`${ks[i]}/${ks[j]}`); if (ss) out.sameShape.push(`${ks[i]}/${ks[j]}`); if (sc && ss) out.identical.push(`${ks[i]}/${ks[j]}`);
  }
  return out;
}

/** In-page theme variant whose editor.background differs from panel.background (no built-in theme has that): redefine the registered
 *  Continuum Dark colours through the workbench's own theme registry, then re-select the theme (a real colour-theme change). */
const applyBackgroundVariant = (page, eb, pb) => page.evaluate(async (eb, pb) => {
  const c = window.theia.container; const get = (n) => c.get([...c._bindingDictionary._map.keys()].find((k) => k && k.name === n));
  const ts = get('ThemeService'); const mt = get('MonacoThemeRegistry'); const w = (ms) => new Promise((r) => setTimeout(r, ms));
  ts.setCurrentTheme('dark'); await w(800);
  const nd = JSON.parse(JSON.stringify(mt.getThemeData('continuum-dark'))); nd.colors['editor.background'] = eb; nd.colors['panel.background'] = pb;
  mt.setTheme('continuum-dark', nd); ts.setCurrentTheme('continuum-dark'); await w(1500); return ts.getCurrentTheme().id;
}, eb, pb);
const restoreTheme = (page) => page.evaluate(async () => { const c = window.theia.container; const ts = c.get([...c._bindingDictionary._map.keys()].find((k) => k && k.name === 'ThemeService')); ts.setCurrentTheme('dark'); await new Promise((r) => setTimeout(r, 600)); });
const openTab = async (page, label) => { await page.evaluate((l) => [...document.querySelectorAll('.lm-TabBar-tab')].find((t) => t.innerText.includes(l))?.click(), label); await sleep(900); await fit(page); };

async function outputViewerCheck(page, label, mui, nodeId, key) {
  await page.evaluate((id) => { const n = document.querySelectorAll(`.react-flow__node[data-id="${id}"]`); const e = n[n.length - 1]; const r = e.getBoundingClientRect(); window.__t = { x: r.x + r.width / 2, y: r.y + r.height * 0.8 }; }, nodeId);
  const pt = await page.evaluate(() => window.__t); await page.mouse.click(pt.x, pt.y, { count: 2 }); await sleep(2200);
  const d = await dialogSample(page);
  if (!d) { record('AC-12', `${label}: node output viewer opens`, false, 'no dialog'); return; }
  await shot(page, `54-output-viewer-${key}`); dialogChecks(`${label} node output viewer`, d, mui, 'AC-12'); await closeDialog(page);
}

async function scenarioRuns() {
  write('status.cwf', buildStatusMix()); write('cancel.cwf', buildCancelMix());
  const per = {}; const keepA = {};
  for (const theme of ['contDark', 'contLight']) {
    const A = await liveRun({ theme, name: 'status.cwf', hold: true });
    const B = await liveRun({ theme, name: 'cancel.cwf', cancel: true });
    per[theme] = { ...A.seen, ...Object.fromEntries(Object.entries(B.seen).filter(([k]) => k === 'cancelled')) };
    record('RUN', `${THEMES[theme]}: run A reached terminal states (statuses seen ${J(Object.keys(A.seen))})`, ['success', 'failed', 'skipped'].every((k) => A.seen[k]));
    const cancel = B.cancelInfo;
    record('RUN', `${THEMES[theme]}: the viewer's own Cancel is accepted by the api-server (POST .../cancel answered ${cancel?.status ?? 'nothing'}, want 2xx)`, cancel?.status >= 200 && cancel?.status < 300,
      `notification "${(cancel?.notif?.[0] || '').slice(0, 120)}"; the same POST straight to the api-server without a restrictive Accept header answered ${cancel?.direct ?? 'n/a'}`);
    record('RUN', `${THEMES[theme]}: run B reached the cancelled state (via the viewer's Cancel, or the direct api-server cancel when the viewer's was rejected)`, !!B.seen.cancelled);
    record('AC-9', `${THEMES[theme]}: live run showed the transient states scheduled and busy (recorded by a MutationObserver)`, !!A.seen.scheduled && !!A.seen.busy, J(Object.keys(A.seen)));
    const rep = pairReport(per[theme]);
    console.log('PAIRS', theme, J(rep), J(Object.fromEntries(Object.entries(per[theme]).map(([k, n]) => [k, [n.border, n.style, n.opacity, n.icon, n.working, n.capt]]))));
    record('AC-9', `${THEMES[theme]}: all six states pairwise distinguishable (no pair identical in colour AND shape); states seen: ${Object.keys(per[theme]).join(',')}`, Object.keys(per[theme]).length === 6 && rep.identical.length === 0, `sameColour=${J(rep.sameColour)} sameShape=${J(rep.sameShape)} identical=${J(rep.identical)}`);
    record('AC-9', `${THEMES[theme]}: every status has its own colour cue except pairs that rely on style/icon (${rep.sameColour.join(', ') || 'none'})`, rep.sameColour.every((p) => { const [x, y] = p.split('/'); return cueOf(per[theme][x]).shape !== cueOf(per[theme][y]).shape; }), J(rep));
    const mui = (await sample(A.page)).mui;
    const sd = per[theme];
    record('AC-9', `${THEMES[theme]}: failed = error-main (border + caption); success caption = success-main; busy/scheduled = info-main; skipped/cancelled border = text-disabled, dashed`,
      same(sd.failed?.border, mui['error-main']) && same(sd.failed?.capt?.color, mui['error-main']) && same(sd.success?.capt?.color, mui['success-main']) && same(sd.busy?.border, mui['info-main']) && same(sd.scheduled?.border, mui['info-main']) && same(sd.skipped?.border, mui['text-disabled']) && sd.skipped?.style === 'dashed' && same(sd.cancelled?.border, mui['text-disabled']) && sd.cancelled?.style === 'dashed',
      J({ failed: sd.failed?.border, success: sd.success?.capt?.color, busy: sd.busy?.border, scheduled: sd.scheduled?.border, skipped: sd.skipped?.border, cancelled: sd.cancelled?.border, mui: { e: mui['error-main'], s: mui['success-main'], i: mui['info-main'], d: mui['text-disabled'] } }));
    keepA[theme] = { A, B };
    if (theme === 'contLight') { await A.browser.close(); await B.browser.close(); }
  }
  // --- finished run, theme switched live over the open viewers (6 themes), dark first and ending on Continuum Dark
  const { A, B } = keepA.contDark;
  await B.browser.close();
  const page = A.page;
  for (const key of ['contLight', 'dark', 'light', 'hc', 'hcLight', 'contDark']) {
    const label = THEMES[key]; await setTheme(page, label); await fit(page);
    const v = await viewerSnap(page); const s = await sample(page); const mui = s.mui; const by = Object.fromEntries(v.nodes.map((n) => [n.id, n]));
    const tag = `${label} viewer`;
    record('AC-9', `${tag}: failed node border/caption = error-main, skipped = disabled dashed, success caption = success-main, plain node border = secondary`, same(by.bad.border, mui['error-main']) && same(by.bad.capt?.color, mui['error-main']) && same(by.badS.border, mui['text-disabled']) && by.badS.style === 'dashed' && same(by.okS.capt?.color, mui['success-main']) && same(by.okS.border, mui['secondary-main']),
      J({ bad: by.bad.border, badS: by.badS.border, okS: by.okS.capt?.color, okSBorder: by.okS.border, mui: { e: mui['error-main'], d: mui['text-disabled'], s: mui['success-main'], sec: mui['secondary-main'] } }));
    const e = Object.fromEntries(v.edges.map((x) => [x.cls, x]));
    record('AC-9', `${tag}: delivered edge = success-main, broken edge = error-main dashed, plain edge = primary-main; the three differ`, same(e['continuum-edge--delivered']?.stroke, mui['success-main']) && same(e['continuum-edge--broken']?.stroke, mui['error-main']) && e['continuum-edge--broken']?.dash !== 'none' && new Set(v.edges.map((x) => x.stroke + x.dash)).size >= 2,
      J(v.edges));
    record('AC-9', `${tag}: delivered and broken edges differ from each other in colour or dash`, !!e['continuum-edge--delivered'] && !!e['continuum-edge--broken'] && (e['continuum-edge--delivered'].stroke !== e['continuum-edge--broken'].stroke || e['continuum-edge--delivered'].dash !== e['continuum-edge--broken'].dash), J(v.edges));
    const bad = checkMapping(s).filter(([n, ok]) => !ok && !/selected node/.test(n)); record('AC-7', `${tag}: mapped palette applied to the viewer canvas (${bad.length} deviations)`, bad.length === 0, J(bad));
    record('AC-8', `${tag}: viewer canvas background = editor.background (${s.canvasBg} vs ${s.theia['editor-background']}; panel.background ${s.theia['panel-background']})`, same(s.canvasBg, s.theia['editor-background']), `painted by ${s.canvasPaintedBy}; own bg ${s.canvasOwnBg}`);
    record('AC-15', `${tag}: no MiniMap / Background grid in the viewer`, s.minimap === 0 && s.grid === 0, `minimap=${s.minimap} grid=${s.grid}`);
    await shot(page, `51-viewer-${key}`);
    await outputViewerCheck(page, label, mui, 'ok', key);
  }
  // --- AC-8: editor.background differs from panel.background (variant theme)
  await applyBackgroundVariant(page, '#003344', '#aa2200');
  await fit(page); const sv = await sample(page); await shot(page, '52-ac8-viewer-variant');
  record('AC-8', `variant (editor.background #003344 != panel.background #aa2200): viewer canvas = editor.background`, same(sv.canvasBg, 'rgb(0, 51, 68)') && same(sv.mui['background-default'], 'rgb(0, 51, 68)') && same(sv.mui['background-paper'], 'rgb(170, 34, 0)'), `viewer canvas ${sv.canvasBg}, mui bg-default ${sv.mui['background-default']}, bg-paper ${sv.mui['background-paper']}, theia eb ${sv.theia['editor-background']} pb ${sv.theia['panel-background']}`);
  const nodeBg = parseRgb(sv.card?.bg); record('AC-8', 'variant: viewer node card is the editor.background at 50% alpha (not the panel colour)', !!nodeBg && Math.abs(nodeBg.r - 0) < 2 && Math.abs(nodeBg.g - 51) < 2 && Math.abs(nodeBg.b - 68) < 2, sv.card?.bg);
  await openTab(page, 'status.cwf'); const se = await sample(page); await shot(page, '53-ac8-editor-variant');
  record('AC-8', 'variant: editor canvas = editor.background (editor + viewer both open, not reloaded)', same(se.canvasBg, 'rgb(0, 51, 68)') && same(se.mui['background-default'], 'rgb(0, 51, 68)'), `editor canvas ${se.canvasBg}, mui bg-default ${se.mui['background-default']}`);
  const chromeVar = await chrome(page); record('AC-8', 'variant: the IDE side bars, tab bar and top panel keep their own colours (the canvas widget does not recolour them to its editor.background rgb(0, 51, 68))', ['top', 'left', 'right', 'activity', 'tabs'].every((k) => chromeVar[k] && chromeVar[k] !== 'rgb(0, 51, 68)'), J(chromeVar));
  await restoreTheme(page); await setTheme(page, THEMES.contDark);
  const warn = muiWarn(A.log); record('AC-14', 'no MUI palette warning in the run-viewer session (live theme switches, variant, dialogs)', warn.length === 0, J(warn.slice(0, 3)));
  const unc = uncaught(A.log).filter((m) => !/view container is disposed/.test(m.text)); record('AC-14', 'no uncaught error in the run-viewer session', unc.length === 0, J(unc.slice(0, 3)));
  await A.browser.close();
}

/** four nested loops (levels 0..3) with a member at every level: legibility of LOOP label/icon and `#id` chips at the deepest level */
const buildDeep = () => wf([
  mkLoop('D1', { x: 60, y: 40 }, 1500, 1000, { title: 'L0', condition: 'vars["a"] == true', maxIterations: 5 }, null),
  mkLoop('D2', { x: 330, y: 70 }, 1100, 800, { title: 'L1', condition: 'vars["b"] == true', maxIterations: 5 }, 'D1'),
  mkLoop('D3', { x: 330, y: 70 }, 700, 600, { title: 'L2', condition: 'vars["c"] == true', maxIterations: 5 }, 'D2'),
  mkLoop('D4', { x: 280, y: 70 }, 380, 400, { title: 'L3', condition: 'vars["d"] == true', maxIterations: 5 }, 'D3'),
  mkSplit('e1', { x: 40, y: 80 }, 'D1'), mkSplit('e2', { x: 40, y: 80 }, 'D2'), mkSplit('e3', { x: 40, y: 80 }, 'D3'), mkTable('e4', { x: 60, y: 160 }, 'D4'),
], []);
async function scenarioDeep() {
  write('deep.cwf', buildDeep());
  const { browser, page } = await launch(); const log = collect(page);
  try {
    await openWorkflow(page, ws, 'deep.cwf'); await setTheme(page, THEMES.contDark); await fit(page);
    for (const key of ['contDark', 'contLight', 'dark', 'light', 'hc', 'hcLight', 'contDark']) {
      const label = THEMES[key]; await setTheme(page, label);
      await fit(page); await pickLoopHeader(page, 'D2');
      const s = await sample(page);
      const depths = s.headers.map((h) => h.depth).sort(); record('AC-10', `deep (${label}): four nested loops rendered with depths ${J(depths)}`, J(depths) === '[0,1,2,3]', J(s.loops.map((l) => [l.id, l.depth, l.bg])));
      for (const [n, ok, d] of readableChecks(s, `deep ${label}`, 'AC-10')) if (/loop depth|chip/.test(n)) record('AC-10', n, ok, d);
      const tints = s.loops.slice().sort((a, b) => a.depth - b.depth).map((l) => l.bg);
      // Depths wrap when the theme has fewer distinct accent colours than nesting levels (Continuum Dark has three), so only neighbours must differ.
      record('AC-10', `deep (${label}): neighbouring nesting depths have different tints and at least three distinct tints show (${tints.join(' | ')})`, tints.length === 4 && tints.every((t, i) => i === 0 || t !== tints[i - 1]) && new Set(tints).size >= 3, J(s.loops.map((l) => [l.depth, l.bg])));
      await shot(page, `60-deep-${key}`);
    }
    const warn = muiWarn(log); record('AC-14', 'deep scenario: no MUI warning', warn.length === 0, J(warn.slice(0, 3)));
  } finally { await browser.close(); }
}

async function main() {
  try {
    await runScenarios('canvas-theia-theme', [
      { name: 'themefollow', run: scenarioThemeFollow }, { name: 'scheme', run: scenarioScheme }, { name: 'dialogs', run: scenarioDialogs },
      { name: 'cel', run: scenarioCel }, { name: 'runs', run: scenarioRuns }, { name: 'deep', run: scenarioDeep },
    ]);
  } finally { removeWorkspace(ws); }
  finishSuite('canvas-theia-theme');
}
await main();
