// Pure helpers: no k6 imports, so they can be unit-tested with `node --test` (see test/util.test.js).

/**
 * `status` of a run record (`GET /api/v1/workflow-runs/{workflowId}`): `PENDING` (inserted at start), then what the
 * orchestration service publishes: `STARTED`, `RUNNING`, and one of the final values below.
 */
const TERMINAL = new Set(['FINISHED', 'FAILED', 'CANCELLED', 'TERMINATED']);

export function isTerminal(status) {
  return TERMINAL.has(status);
}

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
 * Copy of a fixture workflow with a new id and a path-like, URL-safe name. Workflow runs have no delete endpoint,
 * so the `systest/<runId>/...` prefix in the name is the only way to find test data afterwards.
 */
export function renameWorkflow(model, { runId, tenant, n }, rnd = Math.random) {
  const copy = JSON.parse(JSON.stringify(model));
  copy.id = randomHex(64, rnd);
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
 * Splits a stored output reference, `{remote}<workflowId>/<nodeId>/output.<port>.parquet`, into the node and port
 * it names. `/api/v1/data` is addressed by the run's workflow id (the one the start call returns), so the first
 * segment is not used for addressing; `storedUnder` (below) checks it. Returns undefined for anything that isn't
 * such a reference.
 */
export function parseStoredPath(path) {
  const m = /^\{remote\}([^/]+)\/([^/]+)\/output\.([^.]+)\.[A-Za-z0-9]+$/.exec(String(path || ''));
  return m ? { nodeId: m[2], outputId: m[3] } : undefined;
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

export function isProblemJson(contentType) {
  return typeof contentType === 'string' && contentType.indexOf('application/problem+json') === 0;
}
