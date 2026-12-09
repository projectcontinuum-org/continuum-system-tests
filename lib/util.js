// Pure helpers: no k6 imports, so they can be unit-tested with `node --test` (see test/util.test.js).

/**
 * `status` of a run record (`GET /api/v1/workflow-runs/{workflowId}`): `PENDING` (inserted at start), then what the
 * orchestration service publishes: `STARTED`, `RUNNING`, and one of the final values below.
 */
const TERMINAL = new Set(['FINISHED', 'FAILED', 'CANCELLED', 'TERMINATED']);

export function isTerminal(status) {
  return TERMINAL.has(status);
}

/**
 * The range of workflow file-format versions this platform accepts, both ends inclusive (the platform's
 * `WORKFLOW_SUPPORTED_VERSION_MIN` / `WORKFLOW_SUPPORTED_VERSION_MAX` in continuum-commons). Every workflow a suite
 * sends carries a `version`; the server refuses a missing one, one below the minimum or above the maximum (and zero
 * or negative) with a 400. Suites write the newest, the maximum.
 */
export const WORKFLOW_SUPPORTED_VERSION_MIN = 1;
export const WORKFLOW_SUPPORTED_VERSION_MAX = 1;

export function randomHex(length, rnd = Math.random) {
  let out = '';
  while (out.length < length) {
    out += Math.floor(rnd() * 16).toString(16);
  }
  return out;
}

/** Short id that makes this run's tenants and workflows unique and easy to find again. */
export function newRunId(now = Date.now(), rnd = Math.random) {
  return `${now.toString(36)}${randomHex(4, rnd)}`;
}

/**
 * Copy of a fixture workflow with a path-like, URL-safe name and the current format `version`. Workflow runs have no
 * delete endpoint, so the `systest/<runId>/...` prefix in the name is the only way to find test data afterwards.
 */
export function renameWorkflow(model, { runId, tenant, n }) {
  const copy = JSON.parse(JSON.stringify(model));
  copy.version = WORKFLOW_SUPPORTED_VERSION_MAX;
  copy.name = `/systest/${runId}/${tenant}/wf-${n}.cwf`;
  return copy;
}

/**
 * A copy of a workflow model with one more node and one more edge: a copy of the node `copyOf` under the id `newId`,
 * fed by the port `fromPort` of the node `from` into its input `toPort`. Given a chain `from -> copyOf` the new node is
 * a sibling of `copyOf`: neither an ancestor of it nor downstream of it. The model itself is not changed.
 *
 * Throws when `from` or `copyOf` is not a node of the model or `newId` already is: a model that did not change as
 * asked would test something else.
 */
export function withBranch(model, { from, copyOf, newId, fromPort = 'data', toPort = 'data' }) {
  const copy = JSON.parse(JSON.stringify(model));
  const nodes = copy.nodes || [];
  const template = nodes.find((n) => n.id === copyOf);
  if (!template || !nodes.some((n) => n.id === from) || nodes.some((n) => n.id === newId)) {
    throw new Error(`withBranch needs the nodes '${from}' and '${copyOf}' in the model, and no node '${newId}'`);
  }
  const node = JSON.parse(JSON.stringify(template));
  node.id = newId;
  // Below the original, so that the model also reads well when it is opened in the workbench.
  for (const key of ['position', 'positionAbsolute']) {
    if (node[key]) {
      node[key] = { x: node[key].x, y: node[key].y + 220 };
    }
  }
  copy.nodes = [...nodes, node];
  copy.edges = [
    ...(copy.edges || []),
    { type: 'BaseEdge', source: from, sourceHandle: fromPort, target: newId, targetHandle: toPort, id: `reactflow__edge-${from}${fromPort}-${newId}${toPort}` },
  ];
  return copy;
}

/** Spring `Page` serialised via DTO: `{content: [...], page: {...}}`. */
export function pageContent(body) {
  return body && Array.isArray(body.content) ? body.content : [];
}

export function safeJson(body) {
  try {
    return JSON.parse(body);
  } catch (e) {
    return undefined;
  }
}

/**
 * Splits a stored output reference into the node and port it names. A worker writes
 * `{remote}<workflowId>/<nodeId>/<executionFolder>/output.<port>.parquet` (one execution folder per attempt); only that
 * shape is valid. `/api/v1/data` is addressed by the run's workflow id (the one the start call returns) and the
 * api-server finds the execution folder itself, so neither the first segment nor the execution folder is returned;
 * `storedUnder` (below) checks the first segment. Returns undefined for anything that isn't such a reference.
 */
export function parseStoredPath(path) {
  // workflow id / node id / execution folder / output.<port>.<extension>
  const m = /^\{remote\}([^/]+)\/([^/]+)\/([^/]+)\/output\.([^.]+)\.[A-Za-z0-9]+$/.exec(String(path || ''));
  return m ? { nodeId: m[2], outputId: m[4] } : undefined;
}

/** True when a stored output reference lies under `{remote}<workflowId>/` (outputs are stored by workflow id). */
export function storedUnder(path, workflowId) {
  return typeof path === 'string' && !!workflowId && path.indexOf(`{remote}${workflowId}/`) === 0;
}

/**
 * Deep copy of cached outputs (`nodeId -> port -> {data}`) with the first path segment of every `{remote}` table
 * location replaced by `workflowId` (used to point a partial run at a run that does not exist). The replacement is a
 * function, so a `$` in the id is kept as it is and never read as a replacement pattern (`$&`, `$1`, `$$`).
 */
export function withOutputsRunId(outputs, workflowId) {
  const copy = JSON.parse(JSON.stringify(outputs || {}));
  for (const node of Object.keys(copy)) {
    for (const port of Object.keys(copy[node] || {})) {
      const entry = copy[node][port];
      if (entry && typeof entry.data === 'string' && entry.data.indexOf('{remote}') === 0) {
        entry.data = entry.data.replace(/^\{remote\}[^/]+\//, () => `{remote}${workflowId}/`);
      }
    }
  }
  return copy;
}

/**
 * Deep copy of cached outputs (`nodeId -> port -> {data}`) in which the `data` of one port is replaced by `data` (a
 * location text, or any other value to send). Throws when the node or port is not in `outputs`, so a mistyped id
 * cannot turn a "broken location" request into a different request without anyone noticing.
 */
export function withPortData(outputs, nodeId, outputId, data) {
  const copy = JSON.parse(JSON.stringify(outputs || {}));
  if (!copy[nodeId] || !copy[nodeId][outputId]) {
    throw new Error(`no cached output '${outputId}' for node '${nodeId}'`);
  }
  copy[nodeId][outputId].data = data;
  return copy;
}

/**
 * Deep copy of cached outputs (`nodeId -> port -> {data, status, ...}`) in which one port of one node is missing: a
 * cache whose entry for the node holds the other ports (a flow variable, the second table port) but not the one that
 * the next node reads. Throws when the node or port is not in `outputs`, like `withPortData`, so a mistyped id cannot
 * turn this into a request that changed nothing.
 */
export function withoutPort(outputs, nodeId, outputId) {
  const copy = JSON.parse(JSON.stringify(outputs || {}));
  if (!copy[nodeId] || !copy[nodeId][outputId]) {
    throw new Error(`no cached output '${outputId}' for node '${nodeId}'`);
  }
  delete copy[nodeId][outputId];
  return copy;
}

/**
 * Deep copy of cached outputs in which the `status` of one port of one node is `status` (`FAILED`: the port holds no
 * reusable result, whatever its data is). Throws when the node or port is not in `outputs`, like `withPortData`.
 */
export function withPortStatus(outputs, nodeId, outputId, status) {
  const copy = JSON.parse(JSON.stringify(outputs || {}));
  if (!copy[nodeId] || !copy[nodeId][outputId]) {
    throw new Error(`no cached output '${outputId}' for node '${nodeId}'`);
  }
  copy[nodeId][outputId].status = status;
  return copy;
}

/**
 * The stored `{remote}` reference of one port of one node in a run record's `data.nodeToOutputMap`, or undefined when
 * the node has no such table output. The reference starts with the id of the run that wrote the file, so comparing it
 * tells a node that was reused from an earlier run (the earlier run's id) from one that ran again (this run's id).
 */
export function referenceOf(record, nodeId, outputId = 'data') {
  const entry = storedReferenceEntriesOf(record).find((e) => e.nodeId === nodeId && e.outputId === outputId);
  return entry ? entry.reference : undefined;
}

/**
 * The four parts of a stored output reference `{remote}<workflowId>/<nodeId>/<executionFolder>/output.<port>.parquet`
 * as `{workflowId, nodeId, folder, file}`, or undefined when the text does not have exactly that shape (a part may be
 * any text without `/`, even empty or `..`: this only splits, it does not validate).
 */
export function splitReference(reference) {
  const m = /^\{remote\}([^/]*)\/([^/]*)\/([^/]*)\/([^/]*)$/.exec(String(reference));
  return m ? { workflowId: m[1], nodeId: m[2], folder: m[3], file: m[4] } : undefined;
}

/** The reference text of `{workflowId, nodeId, folder, file}`: the inverse of `splitReference`. */
export function joinReference({ workflowId, nodeId, folder, file }) {
  return `{remote}${workflowId}/${nodeId}/${folder}/${file}`;
}

/**
 * Variants of a valid stored reference, each of which breaks one rule of the location format and nothing else, as
 * `[description, location]`: the rules are the prefix, exactly four segments, no empty, `.` or `..` segment, the
 * characters an id may have, the node and port named by the file, and the extension. A server must reject every one.
 * `otherNodeId` is the id of another node (its segment replaces the node segment).
 *
 * Throws when `reference` is not a valid reference: a variant of a reference that is already broken would test
 * something else.
 */
export function brokenLocations(reference, otherNodeId) {
  const p = splitReference(reference);
  if (!p || !p.workflowId || !p.nodeId || !p.folder || !/^output\.[^./]+\.parquet$/.test(p.file) || p.nodeId === otherNodeId) {
    throw new Error(`needs a valid stored reference of a node other than '${otherNodeId}', got: ${reference}`);
  }
  const part = (changes) => joinReference({ ...p, ...changes });
  return [
    ['with ".." as the execution folder', part({ folder: '..' })],
    ['with ".." as the workflow id', part({ workflowId: '..' })],
    ['with "." as the execution folder', part({ folder: '.' })],
    ['with an empty execution folder', part({ folder: '' })],
    ['with an empty workflow id', part({ workflowId: '' })],
    ['with a slash before the workflow id', `{remote}/${p.workflowId}/${p.nodeId}/${p.folder}/${p.file}`],
    ['with a slash before the prefix', `/${reference}`],
    ['with a backslash in the execution folder', part({ folder: `${p.folder}\\x` })],
    ['with backslashes as the separators', `{remote}${[p.workflowId, p.nodeId, p.folder, p.file].join('\\')}`],
    ['with "%2e%2e" as the execution folder', part({ folder: '%2e%2e' })],
    ['with a newline after the file name', `${reference}\n`],
    ['with a newline after the execution folder', part({ folder: `${p.folder}\n` })],
    ['with the prefix twice', `{remote}${reference}`],
    ['with an upper-case prefix', `{REMOTE}${reference.substring('{remote}'.length)}`],
    ['with a space before the prefix', ` ${reference}`],
    ['without the prefix', reference.substring('{remote}'.length)],
    ['with a colon in the execution folder', part({ folder: `${p.folder}:x` })],
    ['with a space in the workflow id', part({ workflowId: `${p.workflowId} x` })],
    ['with a workflow id of 256 characters', part({ workflowId: 'a'.repeat(256) })],
    ['with too few segments', `{remote}${p.workflowId}/${p.nodeId}/${p.file}`],
    ['with too many segments', `{remote}${p.workflowId}/${p.nodeId}/${p.folder}/x/${p.file}`],
    ['naming another node than its key', part({ nodeId: otherNodeId })],
    ['naming another port than its key', part({ file: 'output.other.parquet' })],
    ['with another file extension', part({ file: p.file.replace(/\.parquet$/, '.csv') })],
    ['with a file name that is not output.<port>.parquet', part({ file: 'data.parquet' })],
    ['with an empty file name', part({ file: '' })],
  ];
}

/** The text of a JSON value with the keys of every object in sorted order, so equal values give equal text. */
export function canonicalJson(value) {
  if (value === undefined) {
    return 'undefined';
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** True when two JSON values are equal whatever order the keys of their objects came in. */
export function sameJson(a, b) {
  return canonicalJson(a) === canonicalJson(b);
}

/** True when both lists hold the same texts in any order (a different count or a different text is a difference). */
export function sameMessages(actual, expected) {
  if (!Array.isArray(actual) || !Array.isArray(expected) || actual.length !== expected.length) {
    return false;
  }
  const a = [...actual].sort();
  const e = [...expected].sort();
  return a.every((message, i) => message === e[i]);
}

/** Every raw stored reference (`data` of each port) in a run record's `data.nodeToOutputMap`, junk included. */
export function storedReferencesOf(record) {
  const map = (record && record.data && record.data.nodeToOutputMap) || {};
  const out = [];
  for (const node of Object.keys(map)) {
    for (const port of Object.keys(map[node] || {})) {
      const data = (map[node][port] || {}).data;
      if (typeof data === 'string' && data.indexOf('{remote}') === 0) {
        out.push(data);
      }
    }
  }
  return out;
}

/** Every output of a run record (`data.nodeToOutputMap`) as parsed {nodeId, outputId} addresses. */
export function outputsOf(record) {
  const map = (record && record.data && record.data.nodeToOutputMap) || {};
  const out = [];
  for (const node of Object.keys(map)) {
    for (const port of Object.keys(map[node] || {})) {
      const parsed = parseStoredPath((map[node][port] || {}).data);
      if (parsed) {
        out.push(parsed);
      }
    }
  }
  return out;
}

/** Flattens node-explorer items (categories hold their matches in `children`) into one list. */
export function flattenTree(items) {
  const out = [];
  const walk = (list) => {
    for (const item of list || []) {
      out.push(item);
      if (item.children) {
        walk(item.children);
      }
    }
  };
  walk(items);
  return out;
}

/**
 * Copy of a workflow model in which node `from` is keyed `to`, in the node list and on both ends of every edge.
 * Used to start a workflow with a hand-written (unsafe) node key such as `../escape`. Throws if `from` is absent.
 */
export function rekeyNode(model, from, to) {
  const copy = JSON.parse(JSON.stringify(model));
  const node = (copy.nodes || []).find((n) => n.id === from);
  if (!node) {
    throw new Error(`no node '${from}' in the model`);
  }
  node.id = to;
  for (const edge of copy.edges || []) {
    if (edge.source === from) {
      edge.source = to;
    }
    if (edge.target === from) {
      edge.target = to;
    }
  }
  return copy;
}

/**
 * JSON text of `value` encoded as ISO-8859-1 bytes (one byte per character), as an ArrayBuffer that k6 sends
 * unchanged. Non-ASCII characters up to U+00FF are written raw (so `é` is the single byte 0xE9, which is not valid
 * UTF-8); control characters such as NUL stay JSON escapes (`\u0000`). Throws for a character above U+00FF.
 */
export function latin1Bytes(value) {
  const text = JSON.stringify(value);
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code > 0xff) {
      throw new Error(`character U+${code.toString(16).toUpperCase().padStart(4, '0')} has no ISO-8859-1 byte`);
    }
    bytes[i] = code;
  }
  return bytes.buffer;
}

/**
 * JSON text of a workflow model whose top-level `version` is the raw JSON token `rawToken`, written exactly as given
 * (for example `1.0`, `1e0`, `"1"`, `true`, `null`, `[]`, `{}` or `2147483648`).
 *
 * `JSON.stringify` cannot do this itself: a JavaScript number has no `1.0` or `1e0` (both print as `1`), so a check
 * that must send them has to build the text. The model is stringified with a unique placeholder string as its
 * `version`, and the quoted placeholder is then cut out and replaced by the token (split and join, so a `$` in the
 * token is never read as a replacement pattern). Throws when the placeholder does not occur exactly once, which means
 * the model already held that text somewhere else.
 */
export function withRawVersion(model, rawToken) {
  const placeholder = '__RAW_VERSION_TOKEN__';
  const parts = JSON.stringify({ ...model, version: placeholder }).split(`"${placeholder}"`);
  if (parts.length !== 2) {
    throw new Error(`the model must not contain the text ${placeholder}`);
  }
  return parts[0] + rawToken + parts[1];
}

export function isProblemJson(contentType) {
  return typeof contentType === 'string' && contentType.indexOf('application/problem+json') === 0;
}

/**
 * Name of one worker execution folder (one per activity attempt, loop iteration included):
 * `<yyyyMMdd>T<HHmmssSSS>Z-<uuid v4, lower case>`, rendered in UTC, never a `:`.
 */
export const EXECUTION_FOLDER_PATTERN = /^\d{8}T\d{9}Z-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function isExecutionFolderName(name) {
  return typeof name === 'string' && EXECUTION_FOLDER_PATTERN.test(name);
}

/**
 * The execution folder a stored reference names, when it has exactly the current shape
 * `{remote}<workflowId>/<nodeId>/<executionFolder>/output.<port>.parquet` for this `workflowId` and `nodeId` and the
 * folder is a valid execution folder name; otherwise undefined (for example a reference of another run or node, a
 * malformed folder, or a reference that is not the current 4-segment shape). The workflow id may contain `:` (scheduled
 * runs) but never `/`.
 */
export function executionFolderOf(reference, workflowId, nodeId) {
  if (typeof reference !== 'string' || !workflowId || !nodeId) {
    return undefined;
  }
  const prefix = `{remote}${workflowId}/${nodeId}/`;
  if (reference.indexOf(prefix) !== 0) {
    return undefined;
  }
  const rest = reference.substring(prefix.length).split('/');
  if (rest.length !== 2 || !/^output\.[^./]+\.parquet$/.test(rest[1])) {
    return undefined;
  }
  return isExecutionFolderName(rest[0]) ? rest[0] : undefined;
}

/**
 * Every `{remote}` reference of a run record with the node it belongs to: `[{nodeId, outputId, reference}]` (the
 * record's map key is the node id; the port is the map key below it).
 */
export function storedReferenceEntriesOf(record) {
  const map = (record && record.data && record.data.nodeToOutputMap) || {};
  const out = [];
  for (const nodeId of Object.keys(map)) {
    for (const outputId of Object.keys(map[nodeId] || {})) {
      const data = (map[nodeId][outputId] || {}).data;
      if (typeof data === 'string' && data.indexOf('{remote}') === 0) {
        out.push({ nodeId, outputId, reference: data });
      }
    }
  }
  return out;
}
