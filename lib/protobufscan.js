// Pure decision helpers for the protobuf runtime scan (`make protobuf-runtime`). They never read files or call docker:
// scripts/protobuf-logscan.sh collects the container logs and scripts/protobuf-logscan.mjs feeds them in here, so the
// rules below can be unit-tested with plain strings.

/**
 * The error names that signal a protobuf (or related guava) version clash at runtime: a method or class one library
 * expects is missing from the version another library put on the classpath, or the generated code refuses the runtime.
 * Each name is matched as a whole word, so the plain word "protobuf" in a normal log line is never a finding.
 */
export const PROTOBUF_ERROR_PATTERNS = [
  'NoSuchMethodError',
  'NoClassDefFoundError',
  'InvalidProtocolBufferException',
  'UnsupportedProtocolBufferVersion',
  'RuntimeVersion',
  'LinkageError',
];

// One case-sensitive, whole-word regular expression per pattern name (Java class names are case-sensitive).
const COMPILED_PATTERNS = PROTOBUF_ERROR_PATTERNS.map((name) => ({ name, regex: new RegExp(`\\b${name}\\b`) }));

/**
 * Finds the lines of a log that name one of the protobuf error classes.
 * @param {string} logText the log of one container (any line endings; empty or undefined means no lines)
 * @returns {{pattern: string, line: string, lineNumber: number}[]} one entry per matching line and pattern, in log
 *   order; `lineNumber` starts at 1
 */
export function findProtobufErrors(logText) {
  const findings = [];
  const lines = String(logText || '').split(/\r?\n/);
  lines.forEach((line, index) => {
    for (const { name, regex } of COMPILED_PATTERNS) {
      if (regex.test(line)) {
        findings.push({ pattern: name, line, lineNumber: index + 1 });
      }
    }
  });
  return findings;
}

/**
 * Turns the findings of every scanned container into one verdict.
 * @param {Object<string, {pattern: string, line: string, lineNumber: number}[]>} findingsByContainer container name to
 *   its findings; a container with an empty list is clean
 * @returns {{ok: boolean, summary: string}} `ok` is false as soon as one container has one finding; the summary names
 *   every container that has findings, with the pattern names and the first matching line
 */
export function verdict(findingsByContainer) {
  const containers = Object.keys(findingsByContainer || {});
  const failing = containers.filter((name) => (findingsByContainer[name] || []).length > 0);
  if (failing.length === 0) {
    return { ok: true, summary: `no protobuf runtime errors in ${containers.length} container log(s)` };
  }
  const parts = failing.map((name) => {
    const findings = findingsByContainer[name];
    const patterns = [...new Set(findings.map((f) => f.pattern))].join(', ');
    return `${name}: ${findings.length} finding(s) [${patterns}], first: ${findings[0].line.trim()}`;
  });
  return { ok: false, summary: `protobuf runtime errors found in ${failing.length} container(s): ${parts.join('; ')}` };
}
