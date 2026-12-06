// Browser scenario: the Node Docs tab of the bottom panel is titled with the node's display name, not a piece cut out of its id.
//
// Run (compose workbench built WITH these changes serving; stack from `make up`; see the README, "Browser (UI) suites"):
//   WORKBENCH_URL=http://127.0.0.1:3002 PASSTHROUGH=1 SHOT_DIR=/abs/path/to/screenshots \
//     PUPPETEER_PATH=/abs/path/to/node_modules/puppeteer node suites/ui/node-docs.mjs
// Env: see lib.mjs. ONLY=<docs-title>; an unknown name exits 1. About 1 minute. Read-only: it creates no data.
//
// Scenarios:
//   docs-title  the display names come from the node registry (GET /api/v1/node-explorer/search, field `name`, the text the
//               Node Explorer tree shows). Clicking the info icon of a tree node opens a tab labelled "Docs: <name>" (never the
//               class-name fragment of the id), whose caption (Theia shows it as the hover tooltip of the tab) is the full node id and whose body renders the
//               node's documentation markdown. While that tab is still a preview, the info icon of a second node switches the same
//               tab (label, caption, content). After the tab is pinned with a double-click, a third node opens a second tab and the
//               pinned one keeps its label and caption.
import { API, WORKBENCH_URL, launch, record, shot, sleep, openSideTab, runScenarios, finishSuite, waitFor, dblclick } from './lib.mjs';

// Registered nodes of the feature-base module; their display names are read from the API, not written down here.
const NODE_IDS = [
  'org.projectcontinuum.feature.base.analytics.node.TextNormalizerNodeModel',
  'org.projectcontinuum.feature.base.analytics.node.CryptoHasherNodeModel',
  'org.projectcontinuum.feature.base.analytics.node.SplitNodeModel',
];

/** The registry's display name of a node id, with the category that holds it (the tree shows the node under it). */
async function registryEntry(nodeId) {
  const r = await fetch(`${API}/api/v1/node-explorer/search?query=${encodeURIComponent(nodeId)}`);
  if (!r.ok) throw new Error(`node-explorer search for ${nodeId}: HTTP ${r.status}`);
  const walk = (items, category) => items.flatMap((i) => (i.type === 'NODE' ? (i.id === nodeId ? [{ name: i.name, category }] : []) : walk(i.children ?? [], i.name)));
  const hit = walk(await r.json(), undefined)[0];
  if (!hit?.name) throw new Error(`node ${nodeId} is not registered in the node explorer (is the orchestration service up?)`);
  return { nodeId, ...hit };
}

const visibleTreeRow = (page, text) => page.evaluateHandle((t) =>
  [...document.querySelectorAll('.theia-TreeNode')].find((e) => e.getBoundingClientRect().width > 0 && e.innerText.replace(/\s+/g, ' ').trim() === t), text);

async function expandCategory(page, category) {
  if (await (await visibleTreeRow(page, category)).asElement() === null) throw new Error(`category "${category}" is not shown in the Node Explorer`);
  // A category already expanded is left alone (clicking would collapse it).
  const open = await page.evaluate((c) => {
    const row = [...document.querySelectorAll('.theia-TreeNode')].find((e) => e.getBoundingClientRect().width > 0 && e.innerText.trim() === c);
    return !!row?.querySelector('.fa-folder-open');
  }, category);
  if (open) return;
  const bx = await (await visibleTreeRow(page, category)).asElement().boundingBox();
  await page.mouse.click(bx.x + 40, bx.y + bx.height / 2);
  await sleep(600);
}

/** Hover a leaf row of the Node Explorer (the info icon shows on hover) and click its info icon, as a user does. */
async function clickInfoIcon(page, entry) {
  await expandCategory(page, entry.category);
  const row = (await visibleTreeRow(page, entry.name)).asElement();
  if (!row) throw new Error(`node "${entry.name}" is not shown in the Node Explorer under "${entry.category}"`);
  await row.scrollIntoView();
  const bx = await row.boundingBox();
  await page.mouse.move(bx.x + 40, bx.y + bx.height / 2);
  await sleep(300);
  const icon = await row.$('.node-docs-info-button');
  if (!icon) throw new Error(`no info icon in the row of "${entry.name}"`);
  const title = await icon.evaluate((e) => e.getAttribute('title'));
  if (title !== 'View Documentation') throw new Error(`info icon title is "${title}"`);
  const ib = await icon.boundingBox();
  await page.mouse.click(ib.x + ib.width / 2, ib.y + ib.height / 2);
}

/**
 * The Node Docs tabs of the bottom panel: label, caption, whether it is a preview. Theia (this version) does not put the caption in a
 * `title` attribute of the tab: it shows it as a hover tooltip (`.theia-hover`), so each tab is hovered with the real mouse and the
 * tooltip text is read. Hidden measuring copies of tabs (ids ending in "-hidden") are ignored.
 */
async function docsTabs(page) {
  const ids = await page.evaluate(() => [...document.querySelectorAll('.lm-TabBar-tab[id^="shell-tab-continuum-node-docs"]')].filter((t) => !t.id.endsWith('-hidden')).map((t) => t.id));
  const tabs = [];
  for (const id of ids) {
    const info = await page.evaluate((i) => {
      const t = document.getElementById(i);
      const r = t?.getBoundingClientRect();
      const labelEl = t?.querySelector('.lm-TabBar-tabLabel');
      return t && { label: (labelEl?.innerText ?? '').trim(), preview: t.classList.contains('continuum-node-docs-preview'),
        fontStyle: labelEl ? getComputedStyle(labelEl).fontStyle : '', titleAttribute: t.getAttribute('title'), x: r.x + r.width / 2, y: r.y + r.height / 2 };
    }, id);
    if (!info) continue;
    await page.mouse.move(700, 300); await sleep(250); // leave the tab so the previous tooltip goes away
    await page.mouse.move(info.x, info.y);
    const caption = await waitFor(() => page.evaluate(() => [...document.querySelectorAll('.theia-hover')].map((e) => e.innerText.trim()).find(Boolean)), 3000, 150);
    tabs.push({ id, label: info.label, caption: caption || info.titleAttribute || '', preview: info.preview, fontStyle: info.fontStyle });
  }
  await page.mouse.move(700, 300);
  return tabs;
}

/** The rendered documentation of the visible Node Docs widget. */
const docsBody = (page) => page.evaluate(() => {
  const el = [...document.querySelectorAll('.node-docs-content')].find((e) => e.getBoundingClientRect().width > 0);
  return el ? { text: el.innerText.trim(), headings: el.querySelectorAll('h1,h2,h3,h4').length, elements: el.querySelectorAll('*').length } : undefined;
});

async function waitDocs(page, fn, timeoutMs = 15000) {
  let last = [];
  await waitFor(async () => { last = await docsTabs(page); return fn(last); }, timeoutMs, 250);
  return last;
}

async function scenarioDocsTitle() {
  const [a, b, c] = await Promise.all(NODE_IDS.map(registryEntry));
  console.log('registry names:', [a, b, c].map((e) => `${e.name} (${e.category})`).join(' | '));
  // The old behaviour cut the id after its last dot; none of the display names may equal that fragment, or the check would prove nothing.
  const fragment = (id) => id.slice(id.lastIndexOf('.') + 1);
  record('Docs title', 'setup: the display names differ from the class-name fragments of their ids', [a, b, c].every((e) => e.name !== fragment(e.nodeId)),
    [a, b, c].map((e) => `${e.name} / ${fragment(e.nodeId)}`).join(' | '));

  const { browser, page } = await launch();
  try {
    await page.goto(WORKBENCH_URL + '/', { waitUntil: 'networkidle2', timeout: 120000 });
    await sleep(5000);
    // The workspace-trust dialog of a fresh browser blocks every click until it is answered.
    await page.evaluate(() => { [...document.querySelectorAll('button')].find((x) => x.innerText.includes('Yes, I trust'))?.click(); });
    await page.waitForFunction(() => [...document.querySelectorAll('.lm-TabBar-tab')].some((e) => e.querySelector('.lm-TabBar-tabLabel')?.innerText.trim() === 'Node Explorer' && e.getBoundingClientRect().width > 0), { timeout: 90000 });
    await sleep(1500);
    // The side bar tab toggles its panel: click until the Node Explorer tree is what is shown.
    for (let i = 0; i < 3 && !(await (await visibleTreeRow(page, a.category)).asElement()); i++) { await openSideTab(page, 'Node Explorer'); await sleep(2500); }
    await shot(page, 'docs-0-node-explorer');

    // 1. first node: label = display name, caption = full id, documentation rendered
    await clickInfoIcon(page, a);
    const first = await waitDocs(page, (t) => t.some((x) => x.caption === a.nodeId));
    const tabA = first?.find((x) => x.caption === a.nodeId);
    record('Docs title', `the info icon of "${a.name}" opens a docs tab labelled "Docs: ${a.name}"`, tabA?.label === `Docs: ${a.name}`, JSON.stringify(first));
    record('Docs title', 'the label is not the class-name fragment of the node id', !!tabA && !tabA.label.includes(fragment(a.nodeId)), tabA?.label);
    record('Docs title', 'the tab caption (hover tooltip) is the full node id', tabA?.caption === a.nodeId, tabA?.caption);
    record('Docs title', 'the new tab is a preview', tabA?.preview === true);
    record('Docs title', 'the preview tab\'s label is italic (computed font-style)', tabA?.fontStyle === 'italic', tabA?.fontStyle);
    await waitFor(async () => (await docsBody(page))?.elements > 5, 15000, 250).catch(() => undefined);
    const bodyA = await docsBody(page);
    record('Docs title', `the documentation markdown of "${a.name}" renders (formatted elements, no loading or error text)`,
      !!bodyA && bodyA.text.length > 40 && bodyA.elements > 5 && !/Loading documentation|Failed to load/i.test(bodyA.text), `${bodyA?.text.length} chars, ${bodyA?.headings} headings, ${bodyA?.elements} elements`);
    await sleep(500); await shot(page, 'docs-1-first-node');

    // 2. preview reuse: the second node switches the same tab
    await clickInfoIcon(page, b);
    const second = await waitDocs(page, (t) => t.some((x) => x.caption === b.nodeId));
    const tabB = second?.find((x) => x.caption === b.nodeId);
    record('Docs title', `the info icon of a second node while the first tab is a preview reuses that tab: one docs tab, labelled "Docs: ${b.name}"`,
      second?.length === 1 && tabB?.label === `Docs: ${b.name}` && tabB.id === tabA?.id, JSON.stringify(second));
    record('Docs title', 'the reused tab\'s caption is the second node\'s full id and the first node\'s is gone', second?.length === 1 && tabB?.caption === b.nodeId && !second.some((x) => x.caption === a.nodeId), tabB?.caption);
    await waitFor(async () => { const d = await docsBody(page); return d && d.elements > 5 && !/Loading/i.test(d.text); }, 15000, 250).catch(() => undefined);
    const bodyB = await docsBody(page);
    record('Docs title', 'the reused tab shows the second node\'s documentation', !!bodyB && !!bodyA && bodyB.text !== bodyA.text && bodyB.text.length > 40, `${bodyB?.text.length} chars`);
    await sleep(500); await shot(page, 'docs-2-preview-reused');

    // 3. pin the tab (double-click), then open a third node: a second tab, the pinned one is unchanged
    if (!tabB) throw new Error(`no docs tab carries the caption ${b.nodeId}: ${JSON.stringify(second)}`);
    const at = await page.evaluate((id) => {
      const t = document.getElementById(id);
      const r = t?.getBoundingClientRect();
      return r && { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    }, tabB.id);
    if (!at) throw new Error('the docs tab disappeared before it could be pinned');
    // A page-side counter tells "the double-click never reached the tab" from "it did and nothing pinned it".
    await page.evaluate(() => { window.__docsDblClicks = 0; document.addEventListener('dblclick', (e) => { if (e.target.closest?.('[id^="shell-tab-continuum-node-docs"]')) window.__docsDblClicks++; }, true); });
    await dblclick(page, at.x, at.y);
    const dblClicks = await page.evaluate(() => window.__docsDblClicks);
    const pinned = await docsTabs(page);
    record('Docs title', 'a double-click on the preview tab pins it (no longer a preview)', pinned.length === 1 && pinned[0].preview === false, `${dblClicks} dblclick event(s) reached the tab; ${JSON.stringify(pinned)}`);
    record('Docs title', 'the pinned tab\'s label is no longer italic (computed font-style normal)', pinned.length === 1 && pinned[0].fontStyle === 'normal', pinned[0]?.fontStyle);
    await shot(page, 'docs-2b-after-double-click');
    await clickInfoIcon(page, c);
    const third = await waitDocs(page, (t) => t.some((x) => x.caption === c.nodeId));
    const tabC = third?.find((x) => x.caption === c.nodeId);
    const tabBAfter = third?.find((x) => x.caption === b.nodeId);
    record('Docs title', `a third node opens a second tab labelled "Docs: ${c.name}" and the pinned tab keeps "Docs: ${b.name}" and its caption`,
      third?.length === 2 && tabC?.label === `Docs: ${c.name}` && tabBAfter?.label === `Docs: ${b.name}` && tabBAfter.id === tabB.id && tabC.id !== tabB.id, JSON.stringify(third));
    await sleep(500); await shot(page, 'docs-3-third-node');
  } catch (e) {
    await shot(page, 'docs-failure').catch(() => undefined);
    throw e;
  } finally { await browser.close(); }
}

await runScenarios('node-docs', [
  { name: 'docs-title', run: scenarioDocsTitle },
]);
finishSuite('node-docs');
