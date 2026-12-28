import test from 'node:test';
import assert from 'node:assert/strict';
import { PROTOBUF_ERROR_PATTERNS, findProtobufErrors, verdict } from '../lib/protobufscan.js';

// Realistic Java log/stack-trace lines, one per error class the scan looks for.
const REALISTIC_LINES = {
  NoSuchMethodError: 'java.lang.NoSuchMethodError: com.google.common.base.Preconditions.checkArgument(ZLjava/lang/String;J)V',
  NoClassDefFoundError: 'Caused by: java.lang.NoClassDefFoundError: com/google/protobuf/GeneratedMessageV3',
  InvalidProtocolBufferException: 'com.google.protobuf.InvalidProtocolBufferException: Protocol message contained an invalid tag (zero).',
  UnsupportedProtocolBufferVersion: 'Caused by: com.google.protobuf.UnsupportedProtocolBufferVersion: gencode 4.36.2 is newer than the runtime',
  RuntimeVersion: 'com.google.protobuf.RuntimeVersion$ProtobufRuntimeVersionException: Detected incompatible Protobuf Gencode/Runtime versions',
  LinkageError: 'java.lang.LinkageError: loader constraint violation: when resolving method "com.google.protobuf.Message.getDescriptorForType()"',
};

test('the pattern list covers every error class and each has a realistic line in this test', () => {
  assert.deepEqual([...PROTOBUF_ERROR_PATTERNS].sort(), Object.keys(REALISTIC_LINES).sort());
});

for (const [pattern, line] of Object.entries(REALISTIC_LINES)) {
  test(`${pattern} is found in a realistic stack-trace line and named`, () => {
    // given a log with normal lines around one failing line
    const log = ['2026-12-15 10:00:00 INFO  Started Worker', line, '\tat com.example.Foo.bar(Foo.java:42)'].join('\n');
    // when it is scanned
    const findings = findProtobufErrors(log);
    // then exactly that line is reported with its pattern name and 1-based line number
    assert.equal(findings.some((f) => f.pattern === pattern && f.line === line && f.lineNumber === 2), true);
  });
}

test('a clean multi-line log has no finding', () => {
  const log = [
    '2026-12-15 10:00:00 INFO  c.c.worker.Starter : Started in 4.2 seconds',
    '2026-12-15 10:00:01 INFO  o.a.k.c.consumer : Subscribed to topic(s): node-registry',
    '2026-12-15 10:00:02 WARN  c.c.Foo : retrying after a timeout',
    '\tat java.base/java.lang.Thread.run(Thread.java:1583)',
  ].join('\n');
  assert.deepEqual(findProtobufErrors(log), []);
});

test('a line that only mentions protobuf is not a finding', () => {
  assert.deepEqual(findProtobufErrors('Using protobuf converter'), []);
  assert.deepEqual(findProtobufErrors('Loaded com.google.protobuf.Message and ProtobufDataConverter'), []);
});

test('a name inside a longer word is not a finding', () => {
  assert.deepEqual(findProtobufErrors('MyLinkageErrorHandler registered'), []);
});

test('empty, undefined and whitespace input give no finding', () => {
  assert.deepEqual(findProtobufErrors(''), []);
  assert.deepEqual(findProtobufErrors(undefined), []);
  assert.deepEqual(findProtobufErrors('\n\n  \n'), []);
});

test('Windows line endings do not shift line numbers', () => {
  const findings = findProtobufErrors(`ok\r\n${REALISTIC_LINES.LinkageError}\r\nok`);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].lineNumber, 2);
});

test('verdict fails on one finding and names the container', () => {
  const findings = findProtobufErrors(REALISTIC_LINES.NoSuchMethodError);
  const result = verdict({ 'continuum-api-server': [], 'continuum-feature-base': findings });
  assert.equal(result.ok, false);
  assert.match(result.summary, /continuum-feature-base/);
  assert.match(result.summary, /NoSuchMethodError/);
  assert.doesNotMatch(result.summary, /continuum-api-server/);
});

test('verdict is ok when every container is clean and when nothing was scanned', () => {
  assert.equal(verdict({ 'continuum-api-server': [], 'continuum-message-bridge': [] }).ok, true);
  assert.equal(verdict({}).ok, true);
  assert.equal(verdict(undefined).ok, true);
});
