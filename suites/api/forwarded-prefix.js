// Gateway behaviour of the Spring services: the `/` redirect keeps the external prefix the gateway sends in
// X-Forwarded-Prefix (api-server -> Swagger UI, credentials-server -> /ui/), and the ProblemDetail of an unknown-node
// 404 carries `instance` = the request path. The test plays the gateway by sending the header itself.
//   ./run.sh suites/api/forwarded-prefix.js
import { check } from 'k6';
import { cfg } from '../../lib/config.js';
import { tenant, tenantIds } from '../../lib/tenant.js';
import { isProblemJson, newRunId, safeJson } from '../../lib/util.js';

export const options = {
  vus: 1,
  iterations: 1,
  thresholds: { checks: ['rate==1'] },
};

export function setup() {
  const runId = cfg.runId || newRunId();
  const [owner] = tenantIds(runId, ['fwd']);
  return { runId, owner };
}

const location = (r) => r.headers.Location || r.headers.location || '';

export default function (d) {
  const t = tenant(d.owner);

  // Redirect with the prefix: the Location starts with the external prefix.
  const api = t.getNoRedirect(cfg.apiServer, '/', { 'X-Forwarded-Prefix': '/api-server' });
  check(api, {
    'api-server: the root answers with a redirect': (r) => r.status >= 300 && r.status < 400,
    'api-server: the redirect keeps the forwarded prefix': (r) => location(r).includes('/api-server/swagger-ui'),
  });
  const cred = t.getNoRedirect(cfg.credentials, '/', { 'X-Forwarded-Prefix': '/credentials-manager' });
  check(cred, {
    'credentials-server: the root answers with a redirect': (r) => r.status >= 300 && r.status < 400,
    'credentials-server: the redirect keeps the forwarded prefix': (r) => location(r).includes('/credentials-manager/ui/'),
  });

  // Without the header nothing is prepended (direct access still works).
  const direct = t.getNoRedirect(cfg.apiServer, '/', {});
  check(direct, {
    'api-server: without a forwarded prefix the redirect is the plain path': (r) => r.status >= 300 && r.status < 400 && !location(r).includes('/api-server'),
  });

  // ProblemDetail instance on an unknown node (404).
  const path = '/api/v1/node-explorer/nodes/org.systest.Missing';
  const miss = t.get(cfg.apiServer, path);
  const body = safeJson(miss.body) || {};
  check(miss, {
    'unknown node: 404': (r) => r.status === 404,
    'unknown node: the body is a ProblemDetail': (r) => isProblemJson(r.headers['Content-Type']),
    'unknown node: instance is the request path': () => body.instance === path,
  });
}
