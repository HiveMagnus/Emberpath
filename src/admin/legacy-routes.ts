import type { MiddlewareHandler } from 'hono';
import { legacyAdminGuide } from '../contracts/upgrades.js';
import { legacyAdminRequests } from '../telemetry/metrics.js';
import type { AppVariables } from '../types/app.js';

const methods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

function legacyOperation(method: string, path: string): string | undefined {
  if (path === '/dashboard/login') return 'dashboard_login';
  if (path.startsWith('/dashboard/api/')) return 'dashboard_api';
  if (path === '/dashboard' || path.startsWith('/dashboard/')) return 'dashboard_page';
  if (method === 'GET' || method === 'HEAD') {
    if (path === '/api/hive/updates') return 'updates';
    if (path === '/api/hive/upgrades/status') return 'upgrade_status';
  }
  if (method === 'POST') {
    if (path === '/api/hive/upgrades/plan') return 'upgrade_plan';
    if (path === '/api/hive/upgrades/apply') return 'upgrade_apply';
  }
}

/** Count refusals as well as successes. No raw paths, IDs or caller-controlled labels. */
export const observeLegacyAdminRoutes: MiddlewareHandler<{ Variables: AppVariables }> = async (context, next) => {
  const { method, path } = context.req;
  const operation = legacyOperation(method, path);
  await next();
  if (!operation) return;

  // Keep upstream links, cookies and redirects intact. No retirement date has been set.
  context.res.headers.append('Link', `<${legacyAdminGuide}>; rel="deprecation"`);
  legacyAdminRequests.inc({
    operation,
    method: methods.has(method) ? method : 'other',
    status_class: `${Math.floor(context.res.status / 100)}xx`,
  });
};
