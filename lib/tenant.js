import http from 'k6/http';
import { cfg } from './config.js';

// Calls whose 4xx answer is the expected, correct outcome (a denied tenant, a rejected input, a missing id) must not
// be counted by k6 as failed requests, or `http_req_failed` becomes meaningless. 5xx and 0 (no answer) still count.
const EXPECT_4XX = http.expectedStatuses({ min: 200, max: 499 });

/**
 * A tenant is just an identity header. Every request is made as one tenant and tagged `tenant:<id>`, so metrics and
 * thresholds can be split per tenant (needed for the noisy-neighbour and isolation suites).
 *
 *   const alice = tenant('systest-abc1-alice');
 *   alice.get(cfg.apiServer, '/api/v1/workflow-runs', { endpoint: 'runs' });
 */
export function tenant(id) {
  const headers = { 'Content-Type': 'application/json', 'x-continuum-user-id': id };
  if (cfg.authMode === 'bearer') {
    const token = cfg.tenantTokens[id];
    if (!token) {
      throw new Error(`AUTH_MODE=bearer but TENANT_TOKENS has no token for tenant '${id}'`);
    }
    headers.Authorization = `Bearer ${token}`;
  }

  const call = (method, base, path, body, tags, extraHeaders = {}) =>
    http.request(method, `${base}${path}`, body === undefined || body === null ? null : JSON.stringify(body), {
      headers: { ...headers, ...extraHeaders },
      tags: { tenant: id, ...tags },
      responseCallback: EXPECT_4XX,
    });

  return {
    id,
    get: (base, path, tags) => call('GET', base, path, null, tags),
    post: (base, path, body, tags, extraHeaders) => call('POST', base, path, body, tags, extraHeaders),
    put: (base, path, body, tags) => call('PUT', base, path, body, tags),
    del: (base, path, tags) => call('DELETE', base, path, null, tags),
    // Sends `body` (a string or an ArrayBuffer, e.g. from util.latin1Bytes) as it is, not JSON-encoded, with the
    // given Content-Type. For charset checks, where the bytes on the wire must not be UTF-8.
    // GET with extra request headers (for example the gateway's X-Forwarded-Prefix) and without following redirects,
    // so a 3xx answer and its Location header can be asserted.
    getNoRedirect: (base, path, extraHeaders, tags) =>
      http.request('GET', `${base}${path}`, null, {
        headers: { ...headers, ...extraHeaders },
        redirects: 0,
        tags: { tenant: id, ...tags },
        responseCallback: EXPECT_4XX,
      }),
    postRaw: (base, path, body, contentType, tags) =>
      http.request('POST', `${base}${path}`, body, {
        headers: { ...headers, 'Content-Type': contentType },
        tags: { tenant: id, ...tags },
        responseCallback: EXPECT_4XX,
      }),
  };
}

/** Tenant ids for this run, e.g. tenants(['alice','bob']) -> ['systest-<runId>-alice', ...]. */
export function tenantIds(runId, names) {
  return names.map((n) => `systest-${runId}-${n}`);
}
