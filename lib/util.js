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
