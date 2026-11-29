// Which scenarios of a browser suite to run, from ONLY=<name>[,<name>...].
//
// Pure (no browser, no process exit) so it can be unit tested; lib.mjs turns an error into exit code 1.
// A name that is not a scenario of the suite is an error: a typo must not silently run nothing and report success.

/**
 * @param {string|undefined} raw    the ONLY value (comma list) or undefined/'' for "everything"
 * @param {string[]} names          the scenario names of the suite, in run order
 * @param {Record<string,string[]>} [requires]  scenario -> scenarios that must also be selected (they produce its input files)
 * @returns {{ selected: string[], error: string|null }}  `selected` keeps run order
 */
export function resolveOnly(raw, names, requires = {}) {
  const asked = String(raw ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!asked.length) return { selected: [...names], error: null };
  const unknown = asked.filter((n) => !names.includes(n));
  if (unknown.length) return { selected: [], error: `unknown ONLY value(s): ${unknown.join(', ')}. Scenarios of this suite: ${names.join(', ')}` };
  const missing = asked.flatMap((n) => (requires[n] ?? []).filter((r) => !asked.includes(r)).map((r) => `${n} needs ${r}`));
  if (missing.length) return { selected: [], error: `${[...new Set(missing)].join('; ')} (use ONLY=${[...new Set([...asked, ...asked.flatMap((n) => requires[n] ?? [])])].join(',')})` };
  return { selected: names.filter((n) => asked.includes(n)), error: null };
}
