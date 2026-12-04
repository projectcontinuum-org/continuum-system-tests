// credentials-server: /api/v1/credential-types and /api/v1/credentials (CRUD, validation, tenant scoping).
// Each tenant has its own credential namespace; credential types are shared and cannot be deleted.
// A NUL anywhere in a body (data key, description, secret value, type schema) is 400 "Invalid request body" with a
// pointer and nothing stored or echoed, also for a Latin-1 body; an unknown charset name on a JSON media type is 400,
// text/plain stays 415 (also with an unknown charset such as klingon).
//   ./run.sh suites/api/credentials.js
import { check } from 'k6';
import { cfg } from '../../lib/config.js';
import { tenant, tenantIds } from '../../lib/tenant.js';
import { isProblemJson, latin1Bytes, newRunId, safeJson } from '../../lib/util.js';

export const options = {
  vus: 1,
  iterations: 1,
  thresholds: { checks: ['rate==1'] },
};

const C = '/api/v1/credentials';
const T = '/api/v1/credential-types';

export function setup() {
  const runId = cfg.runId || newRunId();
  const [owner, other] = tenantIds(runId, ['cred', 'cred-other']);
  return { runId, owner, other };
}

export default function (d) {
  const t = tenant(d.owner);
  const o = tenant(d.other);
  const U = cfg.credentials;
  const type = `ctype-${d.runId}`;
  const name = `cred-${d.runId}`;
  const made = [];

  const create = (body, as = t) => as.post(U, C, body, { endpoint: 'cred_create' });
  const valid = { name, type, typeVersion: '1.0.0', data: { user: 'u', secret: 's3cret' }, description: 'system test' };

  try {
    // --- credential types: create, read, conflict, validation
    const tr = t.post(U, T, { type, version: '1.0.0', schema: { fields: ['user', 'secret'] }, uiSchema: {} }, { endpoint: 'ctype_create' });
    const tb = safeJson(tr.body) || {};
    check(tr, {
      'creating a credential type is 201': (r) => r.status === 201,
      'the type echoes its name, version and schema': () => tb.type === type && tb.version === '1.0.0' && !!tb.schema,
      'the type has timestamps': () => !!tb.createdAt && !!tb.updatedAt,
    });
    const dup = t.post(U, T, { type, version: '1.0.0', schema: {}, uiSchema: {} });
    check(dup, { 'a duplicate type+version is 409': (r) => r.status === 409, 'the conflict explains itself': (r) => /already exists/.test((safeJson(r.body) || {}).error || '') });
    check(t.post(U, T, { type: 'bad name!', version: '1.0.0' }), { 'a type name with invalid characters is 400': (r) => r.status === 400 });
    check(t.post(U, T, { type, version: '', schema: {} }), { 'a blank type version is 400': (r) => r.status === 400 });

    const types = safeJson(t.get(U, T).body) || [];
    check(types, {
      'the type list includes the built-in GENERIC type': (l) => l.some((x) => x.type === 'GENERIC'),
      'the type list includes the new type': (l) => l.some((x) => x.type === type),
    });
    check(safeJson(t.get(U, `${T}/${type}`).body) || [], { 'get types by name returns every version': (l) => Array.isArray(l) && l.length === 1 && l[0].version === '1.0.0' });
    check(t.get(U, `${T}/${type}/1.0.0`), { 'get a type by name and version is 200': (r) => r.status === 200 && (safeJson(r.body) || {}).type === type });
    check(t.get(U, `${T}/no-such-type`), { 'an unknown type is 404': (r) => r.status === 404 });
    check(t.get(U, `${T}/${type}/9.9.9`), { 'an unknown type version is 404': (r) => r.status === 404 });
    // Types are shared and permanent: there is no delete.
    check(t.del(U, `${T}/${type}`), { 'deleting a credential type is not supported (405)': (r) => r.status === 405 });

    // --- credentials: create
    const cr = create(valid);
    const cb = safeJson(cr.body) || {};
    if (cr.status === 201) {
      made.push(name);
    }
    check(cr, {
      'creating a credential is 201': (r) => r.status === 201,
      'it echoes name, type, version and description': () => cb.name === name && cb.type === type && cb.typeVersion === '1.0.0' && cb.description === 'system test',
      'it records the caller as owner and creator': () => cb.userId === d.owner && cb.createdBy === d.owner,
      'it has not been accessed yet or reports when': () => cb.lastAccessedAt === null || typeof cb.lastAccessedAt === 'string',
    });
    check(create(valid), { 'a duplicate name for the same tenant is 409': (r) => r.status === 409 });

    // --- credentials: validation
    check(create({ ...valid, name: '../admin' }), { 'a name with path characters is 400': (r) => r.status === 400 });
    check(create({ ...valid, name: 'has space' }), { 'a name with a space is 400': (r) => r.status === 400 });
    check(create({ ...valid, name: 'x'.repeat(256) }), { 'a name over 255 characters is 400': (r) => r.status === 400 });
    check(create({ ...valid, name: `${name}-nodata`, data: {} }), { 'empty data is 400': (r) => r.status === 400 });
    check(create({ ...valid, name: `${name}-notype`, type: 'no-such-type' }), { 'an unknown type is 404': (r) => r.status === 404 });
    check(create({ ...valid, name: `${name}-nover`, typeVersion: '9.9.9' }), { 'an unknown type version is 404': (r) => r.status === 404 });
    // A body that cannot be parsed, or that lacks a required field, is a client error.
    check(create({ type, typeVersion: '1.0.0', data: { a: 'b' } }), { 'a create with a missing name is 400': (r) => r.status === 400 });
    check(t.post(U, C, 'garbage'), { 'a create with a non-JSON body is 400': (r) => r.status === 400 });

    // --- credentials: read
    const got = t.get(U, `${C}/${name}`, { endpoint: 'cred_get' });
    const gb = safeJson(got.body) || {};
    check(got, {
      'get by name is 200': (r) => r.status === 200,
      'get returns the stored key-value data': () => gb.data && gb.data.user === 'u' && gb.data.secret === 's3cret',
      'reading records lastAccessedAt': () => typeof gb.lastAccessedAt === 'string',
    });
    check(t.get(U, `${C}/no-such-credential`), { 'get of an unknown name is 404': (r) => r.status === 404 });
    check(safeJson(t.get(U, C).body) || [], { 'list contains the credential': (l) => Array.isArray(l) && l.some((c) => c.name === name) });
    check(safeJson(t.get(U, `${C}/type/${type}`).body) || [], { 'list by type finds it': (l) => l.some((c) => c.name === name) });
    check(safeJson(t.get(U, `${C}/type/${type}/1.0.0`).body) || [], { 'list by type and version finds it': (l) => l.some((c) => c.name === name) });
    check(safeJson(t.get(U, `${C}/type/${type}/9.9.9`).body) || [], { 'list by a version that matches nothing is empty': (l) => Array.isArray(l) && l.length === 0 });

    // --- credentials: update. Only the fields sent change.
    const up = t.put(U, `${C}/${name}`, { description: 'changed' }, { endpoint: 'cred_update' });
    const ub = safeJson(up.body) || {};
    check(up, {
      'update is 200': (r) => r.status === 200,
      'the description changed': () => ub.description === 'changed',
      'the data was left untouched': () => ub.data && ub.data.secret === 's3cret',
      'updatedAt moved forward': () => !!ub.updatedAt && ub.updatedAt >= (cb.updatedAt || ''),
    });
    const up2 = safeJson(t.put(U, `${C}/${name}`, { data: { user: 'u2', secret: 'new' } }).body) || {};
    check(up2, { 'the data can be replaced': (c) => c.data && c.data.user === 'u2' && c.data.secret === 'new' });
    check(t.put(U, `${C}/no-such-credential`, { description: 'x' }), { 'update of an unknown name is 404': (r) => r.status === 404 });
    check(t.put(U, `${C}/${name}`, { name: '../admin' }), { 'update to an invalid name is 400': (r) => r.status === 400 });

    // --- the secret is returned in clear to its owner on read (documented behaviour: workers fetch it by name)
    check(safeJson(t.get(U, C).body) || [], { 'the list also returns decrypted data to the owner': (l) => (l.find((c) => c.name === name) || {}).data !== undefined });

    // --- another tenant: its own namespace
    check(o.get(U, `${C}/${name}`), { 'other tenant gets 404 for the credential': (r) => r.status === 404 });
    check(o.put(U, `${C}/${name}`, { description: 'hijack' }), { 'other tenant cannot update it': (r) => r.status === 404 });
    check(o.del(U, `${C}/${name}`), { 'other tenant cannot delete it': (r) => r.status === 404 });
    check(safeJson(o.get(U, C).body) || [], { 'other tenant\'s list is empty': (l) => Array.isArray(l) && l.length === 0 });
    check(safeJson(o.get(U, `${C}/type/${type}`).body) || [], { 'other tenant\'s list by type is empty': (l) => Array.isArray(l) && l.length === 0 });
    // The same name is free in another tenant's namespace, and the two stay independent.
    const sameName = create({ ...valid, data: { who: 'other' } }, o);
    check(sameName, { 'the same name can be created by another tenant': (r) => r.status === 201 });
    check(safeJson(t.get(U, `${C}/${name}`).body) || {}, { 'the first tenant\'s data is unaffected': (c) => c.data && c.data.user === 'u2' });
    check(safeJson(o.get(U, `${C}/${name}`).body) || {}, { 'the other tenant has its own data': (c) => c.data && c.data.who === 'other' });
    o.del(U, `${C}/${name}`);

    // --- delete
    check(t.del(U, `${C}/${name}`), { 'delete is 204': (r) => r.status === 204 });
    made.length = 0;
    check(t.get(U, `${C}/${name}`), { 'a deleted credential is 404': (r) => r.status === 404 });
    check(t.del(U, `${C}/${name}`), { 'deleting it again is 404': (r) => r.status === 404 });

    nulAndCharsetChecks(t, o, d, U, type, valid, made);
  } finally {
    for (const n of made) {
      t.del(U, `${C}/${n}`);
    }
  }
}

// A NUL (\u0000) anywhere in a credentials JSON body is 400 "Invalid request body" with a pointer, before anything is
// stored: PostgreSQL jsonb and text cannot hold it (it used to be a 500), and inside a secret value it would have been
// stored encrypted. The response never echoes the value (it may be a secret) or the NUL. The same holds when the body
// is sent as Latin-1 (`charset=ISO-8859-1`, with an `é` that is not valid UTF-8), and an unknown charset name is 400.
function nulAndCharsetChecks(t, o, d, U, type, valid, made) {
  const LATIN1 = 'application/json;charset=ISO-8859-1';
  const SECRET = 'TopSecretValue';
  const notStored = (credName, label) => {
    check(t.get(U, `${C}/${credName}`), { [`${label}: nothing is stored (get by name is 404)`]: (r) => r.status === 404 });
    check(safeJson(t.get(U, C).body) || [], { [`${label}: the owner's list does not contain it`]: (l) => Array.isArray(l) && !l.some((c) => c.name === credName) });
  };
  const refused = (res, label, pointer) => {
    const p = safeJson(res.body) || {};
    check(res, {
      [`${label} is 400 problem+json "Invalid request body"`]: (r) => r.status === 400 && isProblemJson(r.headers['Content-Type']) && p.title === 'Invalid request body',
      [`${label}: the pointer is ${pointer} and error repeats the detail`]: () => p.pointer === pointer && typeof p.detail === 'string' && p.error === p.detail,
      [`${label}: the response echoes no NUL and no value`]: (r) =>
        r.body.indexOf('\u0000') === -1 && r.body.indexOf(SECRET) === -1 && r.body.indexOf('Secret') === -1 && r.body.indexOf('caf') === -1,
    });
  };
  const cases = [
    ['a NUL in a data key', 'nulkey', { data: { 'us\u0000er': SECRET } }, '/data/us\\u0000er'],
    ['a NUL in the description', 'nuldesc', { description: `Secret\u0000${SECRET}` }, '/description'],
    ['a NUL inside a secret value', 'nulvalue', { data: { user: 'u', secret: `${SECRET}\u0000tail` } }, '/data/secret'],
  ];
  for (const [label, suffix, change, pointer] of cases) {
    const credName = `${valid.name}-${suffix}`;
    const body = { ...valid, name: credName, ...change };
    const res = t.post(U, C, body, { endpoint: 'cred_create_nul' });
    if (res.status === 201) {
      made.push(credName);
    }
    refused(res, `create with ${label}`, pointer);
    notStored(credName, `create with ${label}`);

    const latinName = `${credName}-latin1`;
    // Every Latin-1 body carries an é (byte 0xE9, not valid UTF-8), so a raw-bytes-only check would miss the NUL.
    const latinBody = { ...body, name: latinName, description: `café ${body.description}` };
    const latin = t.postRaw(U, C, latin1Bytes(latinBody), LATIN1, { endpoint: 'cred_create_latin1_nul' });
    if (latin.status === 201) {
      made.push(latinName);
    }
    refused(latin, `Latin-1 create with ${label}`, pointer);
    notStored(latinName, `Latin-1 create with ${label}`);
  }

  // Update and credential-type bodies are checked the same way.
  const upName = `${valid.name}-upd`;
  const upCreated = t.post(U, C, { ...valid, name: upName });
  if (upCreated.status === 201) {
    made.push(upName);
  }
  check(upCreated, { 'a credential for the NUL update check is created (201)': (r) => r.status === 201 });
  refused(t.put(U, `${C}/${upName}`, { description: 'Secret\u0000x' }, { endpoint: 'cred_update_nul' }), 'update with a NUL in the description', '/description');
  check(safeJson(t.get(U, `${C}/${upName}`).body) || {}, {
    'after the refused update the stored credential is unchanged': (c) => c.description === valid.description && c.data && c.data.secret === valid.data.secret,
  });
  const nulType = `${type}-nul`;
  refused(t.post(U, T, { type: nulType, version: '1.0.0', schema: { title: 'Secret\u0000x' }, uiSchema: {} }, { endpoint: 'ctype_create_nul' }),
    'credential type create with a NUL in the schema', '/schema/title');
  check(t.get(U, `${T}/${nulType}/1.0.0`), { 'the refused credential type is not stored (404)': (r) => r.status === 404 });

  // A valid Latin-1 body is accepted and decoded: create, read and delete work.
  const okName = `${valid.name}-latin1-ok`;
  const ok = t.postRaw(U, C, latin1Bytes({ ...valid, name: okName, description: 'résumé', data: { user: 'u', secret: 'café' } }), LATIN1, { endpoint: 'cred_create_latin1_ok' });
  if (ok.status === 201) {
    made.push(okName);
  }
  check(ok, { 'a valid Latin-1 credential without NUL is created (201)': (r) => r.status === 201 });
  const okRead = t.get(U, `${C}/${okName}`);
  const okBody = safeJson(okRead.body) || {};
  check(okRead, {
    'the Latin-1 credential reads back with the decoded é in description and secret': (r) =>
      r.status === 200 && okBody.description === 'résumé' && okBody.data && okBody.data.secret === 'café',
  });
  check(o.get(U, `${C}/${okName}`), { 'the Latin-1 credential: other tenant gets 404': (r) => r.status === 404 });
  check(t.del(U, `${C}/${okName}`), { 'the Latin-1 credential is deleted (204)': (r) => r.status === 204 });
  check(t.get(U, `${C}/${okName}`), { 'the deleted Latin-1 credential is 404': (r) => r.status === 404 });

  const unknownName = `${valid.name}-badcharset`;
  const unknown = t.postRaw(U, C, JSON.stringify({ ...valid, name: unknownName }), 'application/json;charset=x-systest-no-such-charset', { endpoint: 'cred_create_bad_charset' });
  if (unknown.status === 201) {
    made.push(unknownName);
  }
  const up = safeJson(unknown.body) || {};
  check(unknown, {
    'a credential body with an unknown charset name is 400 "Invalid request body", not 415': (r) =>
      r.status === 400 && isProblemJson(r.headers['Content-Type']) && up.title === 'Invalid request body' && up.pointer === undefined && typeof up.error === 'string',
    'the unknown-charset rejection does not echo the charset name or the secret': (r) =>
      r.body.indexOf('x-systest-no-such-charset') === -1 && r.body.indexOf(valid.data.secret) === -1,
  });
  notStored(unknownName, 'create with an unknown charset');
  check(t.postRaw(U, C, 'hello', 'text/plain', { endpoint: 'cred_create_text' }), { 'a text/plain credential body is still 415': (r) => r.status === 415 });
  // Only a JSON media type with an unknown charset is 400; a non-JSON type keeps its 415 whatever the charset.
  check(t.postRaw(U, C, 'hello', 'text/plain;charset=klingon', { endpoint: 'cred_create_text_bad_charset' }), {
    'a text/plain credential body with an unknown charset (klingon) is 415, not 400': (r) => r.status === 415,
  });
  const klingonName = `${valid.name}-klingon`;
  const klingon = t.postRaw(U, C, JSON.stringify({ ...valid, name: klingonName }), 'application/json;charset=klingon', { endpoint: 'cred_create_klingon' });
  if (klingon.status === 201) {
    made.push(klingonName);
  }
  const kp = safeJson(klingon.body) || {};
  check(klingon, {
    'a JSON credential body with charset=klingon is still 400 "Invalid request body"': (r) =>
      r.status === 400 && isProblemJson(r.headers['Content-Type']) && kp.title === 'Invalid request body' &&
      r.body.indexOf('klingon') === -1 && r.body.indexOf(valid.data.secret) === -1,
  });
  notStored(klingonName, 'create with charset=klingon');
}
