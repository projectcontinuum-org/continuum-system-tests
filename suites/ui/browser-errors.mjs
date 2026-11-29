// Which browser console errors and HTTP error responses a UI suite tolerates. Pure, so it can be unit tested.
//
// Entries are the strings lib.mjs collects: `pageerror <message>`, `console <message>` and `http <status> <METHOD> <url>`.
// Everything not on this list fails the run. Add to the list only for a defect that is known, harmless and outside the
// code under test, and say why next to the entry.

export const ALLOWED_BROWSER_ERRORS = [
  // Theia raises this while a view container is torn down (closing a widget or switching a tab); it is not from the workbench extension.
  { re: /^pageerror view container is disposed/, why: 'Theia disposes a view container while a widget closes' },
  // The workbench build serves no favicon, so every page load asks for it once and gets a 404.
  { re: /^http 404 GET \S*\/favicon\.ico(\?|$)/, why: 'no favicon is served' },
  // Theia forwards the plugin host's output to the page console. The host is Node, which prints this deprecation notice for a bundled dependency.
  { re: /^console \S+ plugin-host ERROR \(node:\d+\) \[DEP0040\] DeprecationWarning/, why: 'Node deprecation notice from the Theia plugin host' },
  // A workbench built locally has no Kotlin language server in `.kotlin-ls`, so the bundled Kotlin plugin fails to start it the first time it activates.
  { re: /^console \S+ plugin-manager ERROR Activating plugin 'Kotlin' failed: Launching server using command /, why: 'Kotlin language server is not installed in a local workbench build' },
];

/** Chrome logs a generic "Failed to load resource ... status of 404" console error for every HTTP error response; the `http` entry for the same response carries the URL, so only that one is kept. */
export const isDuplicateOfHttpEntry = (consoleText) => /^Failed to load resource: the server responded with a status of \d{3}/.test(consoleText);

/**
 * @param {string[]} errors   collected entries
 * @param {RegExp[]} [extraAllowed]  extra patterns a scenario tolerates on purpose (for example an error it provokes)
 * @returns {string[]} the entries that are not allowed
 */
export function unexpectedBrowserErrors(errors, extraAllowed = []) {
  const allowed = [...ALLOWED_BROWSER_ERRORS.map((a) => a.re), ...extraAllowed];
  return errors.filter((e) => !allowed.some((re) => re.test(e)));
}
