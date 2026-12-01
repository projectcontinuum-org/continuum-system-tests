// Prints the pieces scripts/registry-ttl.sh feeds to kafka-avro-console-producer.
//   node scripts/registry-probe.mjs schema legacy|ttl          Avro schema (one line of JSON)
//   node scripts/registry-probe.mjs message legacy|ttl [ttl]   one registration (one line of JSON); ttl = whole seconds
//   node scripts/registry-probe.mjs topic                      the topic the bridge consumes registrations from
import { PROBE_TOPIC, probeMessage, probeSchema } from '../lib/registryprobe.js';

const [command, kind, ttlArg] = process.argv.slice(2);

try {
  // Print the Avro schema of the chosen version.
  if (command === 'schema') {
    console.log(JSON.stringify(probeSchema(kind)));
  // Print one registration of the chosen version, stamped with the current time.
  } else if (command === 'message') {
    console.log(JSON.stringify(probeMessage(kind, { nowMs: Date.now(), ttlSeconds: ttlArg === undefined ? undefined : Number(ttlArg) })));
  // Print the topic name the registrations are published to.
  } else if (command === 'topic') {
    console.log(PROBE_TOPIC);
  } else {
    throw new Error('usage: registry-probe.mjs schema|message legacy|ttl [ttlSeconds] | topic');
  }
} catch (e) {
  // A bad command or value is a usage error: say why and exit 2, so the calling script stops.
  console.error(e.message);
  process.exit(2);
}
