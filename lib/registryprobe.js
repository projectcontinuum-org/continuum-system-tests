// Builds the synthetic node registration the node-registry expiry suite publishes by hand, in the two schema
// versions that exist: the previous one (no `ttlSeconds`, what a worker on an older SDK sends) and the current one.
// Pure, no k6 imports: used by scripts/registry-probe.mjs and unit-tested (test/registry.test.js).

/** Node id of the synthetic node; no worker serves it. */
export const PROBE_NODE_ID = 'org.projectcontinuum.systest.RegistryTtlProbeNode';

/** Display title of the probe node; the suite searches for it by this name. */
export const PROBE_TITLE = 'Registry TTL Probe';

/** Category path the probe node is placed under (two levels, so a nested category is exercised too). */
export const PROBE_CATEGORY = 'System Tests/Registry TTL';

/** Task queue announced for the probe node; nothing listens on it, so no workflow is ever run on it. */
export const PROBE_TASK_QUEUE = 'CONTINUUM_REGISTRY_TTL_PROBE_TASK_QUEUE';

/** Kafka topic the message bridge consumes node registrations from. */
export const PROBE_TOPIC = 'continuum-core-event-FeatureRegistration';

/** The two registration versions: `legacy` (previous schema, no TTL) and `ttl` (current schema). */
const KINDS = ['legacy', 'ttl'];

/** Fields of the registration record that exist in both schema versions, in the platform's order. */
const BASE_FIELDS = [
  { name: 'nodeId', type: 'string' },
  { name: 'workerId', type: 'string' },
  { name: 'featureId', type: 'string' },
  { name: 'taskQueue', type: 'string' },
  { name: 'nodeManifest', type: 'string' },
  { name: 'documentationMarkdown', type: 'string' },
  { name: 'registeredAtTimestampUtc', type: { type: 'long', logicalType: 'timestamp-millis' } },
  { name: 'categories', type: { type: 'array', items: 'string' }, default: [] },
  { name: 'extensions', type: { type: 'map', values: 'string' }, default: {} },
];

/** The field only the current schema has: an optional whole-second time to live, null when unreported. */
const TTL_FIELD = { name: 'ttlSeconds', type: ['null', 'int'], default: null };

/** Refuses any registration kind other than `legacy` or `ttl`, so a typo cannot publish something unexpected. */
function requireKind(kind) {
  if (!KINDS.includes(kind)) {
    throw new Error(`kind must be one of ${KINDS.join(', ')}, got: ${kind}`);
  }
}

/** Avro schema of the registration: `legacy` is the previous version without `ttlSeconds`, `ttl` the current one. */
export function probeSchema(kind) {
  requireKind(kind);
  // Same record name and namespace as the platform's schema, so the bridge's Avro reader maps it to its generated class.
  return {
    type: 'record',
    name: 'FeatureRegistrationRequest',
    namespace: 'org.projectcontinuum.core.protocol.event',
    fields: kind === 'ttl' ? [...BASE_FIELDS, TTL_FIELD] : BASE_FIELDS,
  };
}

/** The node definition a registration carries; the bridge reads it as the node's `NodeData`. */
export function probeManifest() {
  return {
    id: PROBE_NODE_ID,
    title: PROBE_TITLE,
    description: 'Synthetic node published by the system tests to check the registry expiry rules',
    nodeModel: PROBE_NODE_ID,
    inputs: {},
    outputs: {},
    properties: {},
    propertiesSchema: {},
  };
}

/**
 * One registration in the JSON encoding `kafka-avro-console-producer` reads (a union value is wrapped with its type).
 * `legacy` has no TTL field; `ttl` needs `ttlSeconds`.
 */
export function probeMessage(kind, { nowMs, ttlSeconds, workerId = 'systest-registry-ttl-probe' }) {
  requireKind(kind);
  // The fields every version has. The node is placed under one category so the palette shows a category for it too.
  const message = {
    nodeId: PROBE_NODE_ID,
    workerId,
    featureId: 'org.projectcontinuum.systest',
    taskQueue: PROBE_TASK_QUEUE,
    nodeManifest: JSON.stringify(probeManifest()),
    documentationMarkdown: '# Registry TTL probe\n\nPublished by the system tests; no worker serves it.\n',
    registeredAtTimestampUtc: nowMs,
    categories: [PROBE_CATEGORY],
    extensions: {},
  };
  // Only the current schema has the TTL field; a union value is written with its type name, as the Avro JSON
  // encoding requires.
  if (kind === 'ttl') {
    if (!Number.isInteger(ttlSeconds) || ttlSeconds <= 0) {
      throw new Error(`ttlSeconds must be a positive integer for kind ttl, got: ${ttlSeconds}`);
    }
    message.ttlSeconds = { int: ttlSeconds };
  }
  return message;
}
