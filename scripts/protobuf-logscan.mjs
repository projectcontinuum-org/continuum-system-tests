// Scans container log files for protobuf runtime errors (see lib/protobufscan.js) and prints one verdict line.
// Usage: node scripts/protobuf-logscan.mjs <container>=<log file> [<container>=<log file> ...]
// Exit code 0 when every log is clean, 1 when any log has a finding, 2 on a usage error. Only reads the files.
import { readFileSync } from 'node:fs';
import { findProtobufErrors, verdict } from '../lib/protobufscan.js';

const specs = process.argv.slice(2);
if (specs.length === 0) {
  console.error('usage: node scripts/protobuf-logscan.mjs <container>=<log file> ...');
  process.exit(2);
}

// Scan each log and collect its findings under the container's name.
const findingsByContainer = {};
for (const spec of specs) {
  const separator = spec.indexOf('=');
  if (separator <= 0) {
    console.error(`protobuf-logscan: '${spec}' is not <container>=<log file>`);
    process.exit(2);
  }
  const container = spec.slice(0, separator);
  const file = spec.slice(separator + 1);
  findingsByContainer[container] = findProtobufErrors(readFileSync(file, 'utf8'));
}

// Print every finding, then the verdict.
for (const [container, findings] of Object.entries(findingsByContainer)) {
  for (const finding of findings) {
    console.log(`${container}:${finding.lineNumber} [${finding.pattern}] ${finding.line.trim()}`);
  }
}
const result = verdict(findingsByContainer);
console.log(`protobuf-logscan: ${result.ok ? 'PASS' : 'FAIL'} - ${result.summary}`);
process.exit(result.ok ? 0 : 1);
