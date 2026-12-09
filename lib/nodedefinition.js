// Pure helpers for the exact node-definition lookup (`GET /api/v1/node-explorer/nodes/{nodeId}`) and the batch
// availability check (`POST /api/v1/node-explorer/nodes/availability`) checked by suites/api/node-explorer.js. No k6
// imports, so they can be unit-tested with `node --test` (see test/nodedefinition.test.js).

/** The three answers of the availability check, one per node id. */
export const AVAILABILITY_STATUSES = ['LIVE', 'EXPIRED', 'UNKNOWN'];

/** The most node ids one availability request may carry, and the most characters one id may have. */
export const AVAILABILITY_MAX_IDS = 500;
export const AVAILABILITY_MAX_ID_LENGTH = 500;

/**
 * The fields of a node's data that the registry owns: what the node type is, how it is shown and what it takes and
 * gives. An instance inside a workflow adds its own `properties` values and runtime state on top of these.
 */
export const REGISTERED_NODE_FIELDS = [
  'id',
  'nodeModel',
  'title',
  'subTitle',
  'description',
  'icon',
  'inputs',
  'outputs',
  'properties',
  'propertiesSchema',
  'propertiesUISchema',
];

/** True for a JSON object (not null, not an array). */
export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** True for a text with at least one visible character. */
export function isFilledText(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/** The registry-owned fields of a node's data, an absent field as null, so two answers compare field by field. */
export function registeredFieldsOf(nodeData) {
  const data = nodeData || {};
  const picked = {};
  for (const field of REGISTERED_NODE_FIELDS) {
    picked[field] = data[field] === undefined ? null : data[field];
  }
  return picked;
}

/**
 * What is wrong with the ports of a node (`inputs` or `outputs`, a map from port id to `{name, contentType}`): an empty
 * list when they are absent (a node without inputs has none) or every port is named and typed.
 */
export function portProblems(ports) {
  if (ports === null || ports === undefined) {
    return [];
  }
  if (!isPlainObject(ports)) {
    return ['the ports are not an object'];
  }
  const problems = [];
  for (const id of Object.keys(ports)) {
    const port = ports[id];
    if (!isPlainObject(port) || !isFilledText(port.name) || !isFilledText(port.contentType)) {
      problems.push(`port '${id}' has no name or no content type`);
    }
  }
  return problems;
}

/** The ids of a list once each, in the order they were first seen. */
export function distinctInOrder(ids) {
  const seen = new Set();
  const out = [];
  for (const id of ids) {
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/**
 * The answer an availability request must get: one `{nodeId, status}` per distinct requested id, in the order the ids
 * were first asked for. `statusOf` maps an id to the status it is known to have.
 */
export function expectedAvailability(requested, statusOf) {
  return distinctInOrder(requested).map((nodeId) => ({ nodeId, status: statusOf(nodeId) }));
}

/** `count` different ids that no worker registers, `<prefix>0000` ... , so a request can be made as large as needed. */
export function unregisteredIds(prefix, count) {
  const ids = [];
  for (let i = 0; i < count; i++) {
    ids.push(`${prefix}${String(i).padStart(4, '0')}`);
  }
  return ids;
}

/**
 * The warnings of a validation answer that say the node data a client sent differs from the registered node (the
 * platform validates with its own copy and reports a difference). A node built from the registered definition must
 * draw none, so this is how the definition a client gets is compared with the platform's own copy.
 */
export function registeredDifferenceWarnings(report) {
  const warnings = report && Array.isArray(report.warnings) ? report.warnings : [];
  return warnings.map((warning) => (warning && warning.message) || '').filter((message) => message.indexOf('differ from the registered node') >= 0);
}
