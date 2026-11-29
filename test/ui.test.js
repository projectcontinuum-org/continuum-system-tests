import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveOnly } from '../suites/ui/only.mjs';
import { unexpectedBrowserErrors, isDuplicateOfHttpEntry } from '../suites/ui/browser-errors.mjs';
import { toWorkbenchPath, uiTmpRoot } from '../suites/ui/workspace.mjs';

const NAMES = ['visual', 'run', 'shapes', 'dialog'];

test('resolveOnly: no value or an empty value selects every scenario in run order', () => {
  assert.deepEqual(resolveOnly(undefined, NAMES), { selected: NAMES, error: null });
  assert.deepEqual(resolveOnly('', NAMES), { selected: NAMES, error: null });
  assert.deepEqual(resolveOnly(' , ', NAMES), { selected: NAMES, error: null });
});

test('resolveOnly: a comma list selects those scenarios, kept in run order', () => {
  assert.deepEqual(resolveOnly('dialog,visual', NAMES), { selected: ['visual', 'dialog'], error: null });
  assert.deepEqual(resolveOnly(' run ', NAMES).selected, ['run']);
});

test('resolveOnly: an unknown name is an error that names it and lists the valid ones', () => {
  const r = resolveOnly('visual,typo', NAMES);
  assert.deepEqual(r.selected, []);
  assert.match(r.error, /unknown ONLY value\(s\): typo/);
  assert.match(r.error, /visual, run, shapes, dialog/);
});

test('resolveOnly: a scenario that needs another one is an error unless that one is selected too', () => {
  const requires = { badge: ['palette'], delete: ['palette'] };
  const names = ['palette', 'badge', 'delete'];
  const r = resolveOnly('badge', names, requires);
  assert.match(r.error, /badge needs palette/);
  assert.match(r.error, /ONLY=badge,palette/);
  assert.deepEqual(resolveOnly('badge,palette', names, requires), { selected: ['palette', 'badge'], error: null });
});

test('browser errors: the Theia disposed-container error and the favicon 404 are allowed, everything else is not', () => {
  const errs = [
    'pageerror view container is disposed',
    'http 404 GET http://127.0.0.1:3013/favicon.ico',
    'http 404 GET http://127.0.0.1:3013/other.json',
    'http 500 POST http://127.0.0.1:3013/api-server/api/v1/workflow',
    'pageerror Cannot read properties of undefined',
    'console Something broke',
  ];
  assert.deepEqual(unexpectedBrowserErrors(errs), errs.slice(2));
});

test('browser errors: the Theia plugin-host notices of a local workbench build are allowed', () => {
  const dep = 'console 2026-11-29T09:46:23.254Z plugin-host ERROR (node:2253564) [DEP0040] DeprecationWarning: The `punycode` module is deprecated.';
  const kotlin = "console 2026-11-29T09:46:23.269Z plugin-manager ERROR Activating plugin 'Kotlin' failed: Launching server using command /x/.kotlin-ls/bin/kotlin-language-server failed.";
  const other = "console 2026-11-29T09:46:23.269Z plugin-manager ERROR Activating plugin 'Continuum' failed: boom";
  assert.deepEqual(unexpectedBrowserErrors([dep, kotlin, other]), [other]);
});

test('browser errors: a scenario can tolerate an error it provokes, and only that one', () => {
  const cancel406 = 'http 406 POST http://x/api-server/api/v1/workflow/abc/cancel';
  const other406 = 'http 406 GET http://x/api-server/api/v1/workflow-runs';
  assert.deepEqual(unexpectedBrowserErrors([cancel406, other406], [/^http 406 POST \S+\/cancel$/]), [other406]);
});

test('browser errors: the generic "Failed to load resource" console line is a duplicate of the http entry', () => {
  assert.equal(isDuplicateOfHttpEntry('Failed to load resource: the server responded with a status of 404 (Not Found)'), true);
  assert.equal(isDuplicateOfHttpEntry('Failed to load resource: net::ERR_CONNECTION_REFUSED'), false);
  assert.equal(isDuplicateOfHttpEntry('Uncaught TypeError'), false);
});

test('toWorkbenchPath: a workspace under the shared folder maps to the same path under the workbench root', () => {
  assert.equal(toWorkbenchPath('/repo/docker/example-workflows/.ui-test-tmp/systest-a-loops-X', '/repo/docker/example-workflows', '/home/continuum/workspace'),
    '/home/continuum/workspace/.ui-test-tmp/systest-a-loops-X');
  assert.equal(toWorkbenchPath('/repo/docker/example-workflows', '/repo/docker/example-workflows', '/home/continuum/workspace'), '/home/continuum/workspace');
});

test('toWorkbenchPath: a folder outside the shared workspace is refused, because the workbench could not see it', () => {
  assert.throws(() => toWorkbenchPath('/tmp/systest-x', '/repo/docker/example-workflows', '/home/continuum/workspace'), /outside the shared workspace/);
  assert.throws(() => toWorkbenchPath('/repo/docker/example-workflows-other/x', '/repo/docker/example-workflows', '/w'), /outside the shared workspace/);
});

test('uiTmpRoot: temporary workspaces live in .ui-test-tmp inside the shared folder', () => {
  assert.equal(uiTmpRoot('/repo/docker/example-workflows'), '/repo/docker/example-workflows/.ui-test-tmp');
});
