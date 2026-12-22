import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { startBridgeHarness, type BridgeHarness } from './iam-bridge-harness.js';

let harness: BridgeHarness;
const origin = 'https://admin.example.com';
const notice = '<https://github.com/HiveMagnus/Emberpath/blob/main/README.md#legacy-admin-routes>; rel="deprecation"';

beforeAll(async () => {
  vi.stubEnv('PROMETHEUS_PREFIX', 'probe_');
  vi.stubEnv('PUBLIC_ADMIN_URL', origin);
  vi.stubEnv('MAX_ADMIN_BODY_BYTES', '1024');
  vi.stubEnv('HIVE_UI_UPGRADE', 'true');
  harness = await startBridgeHarness('off');
  vi.stubEnv('HIVE_COORDINATOR_SOCKET', join(process.env['HIVE_HOME']!, 'test.sock'));
});
beforeEach(async () => {
  harness.reset();
  const { legacyAdminRequests } = await import('../../src/telemetry/metrics.js');
  legacyAdminRequests.reset();
});
afterAll(async () => harness.close());

async function scrape(app: Awaited<ReturnType<BridgeHarness['app']>>) {
  expect((await app.request('/metrics')).status).toBe(401);
  const response = await app.request('/metrics', { headers: { cookie: harness.cookie() } });
  expect(response.status).toBe(200);
  return (await response.text()).split('\n').filter(line => line.startsWith('probe_legacy_admin_requests_total{')).sort();
}

function sample(operation: string, method: string, status: string, count = 1) {
  return `probe_legacy_admin_requests_total{operation="${operation}",method="${method}",status_class="${status}"} ${count}`;
}

function expectNotice(response: Response, status: number) {
  expect(response.status).toBe(status);
  expect(response.headers.get('link')).toContain(notice);
  expect(response.headers.has('sunset')).toBe(false);
}

describe('legacy administration transition', () => {
  it('keeps the dashboard proxy, filters cookies and counts only fixed operation, method and status buckets', async () => {
    const app = await harness.app();
    const headers = { cookie: harness.cookie() + '; other=private; hivemem_dash=stale' };
    expectNotice(await app.request('/dashboard'), 200);
    const login = await app.request('/dashboard/login', { method: 'POST', headers, body: 'synthetic-login' });
    expectNotice(login, 303);
    expect(login.headers.get('link')).toContain('</v1/capabilities>; rel="help"');
    expect(login.headers.get('location')).toBe('/dashboard');
    expect(login.headers.getSetCookie()).toEqual(['hivemem_dash=fresh; HttpOnly', 'hivemem_old=; Max-Age=0']);
    expect(login.headers.get('cache-control')).toBe('no-store');
    expect(login.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await login.json()).toEqual({ cookie: 'hivemem_dash=stale' });

    for (const id of ['synthetic-one', 'synthetic-two']) {
      const denied = await app.request('/dashboard/api/sessions/' + id + '?key=private', { method: 'DELETE', headers });
      expectNotice(denied, 403);
      expect(await denied.json()).toEqual({ cookie: 'hivemem_dash=stale' });
    }
    expectNotice(await app.request('/dashboard/unknown', { method: 'PROPFIND' }), 200);
    expectNotice(await app.request('/dashboard/api/sessions', { method: 'POST', body: 'x'.repeat(2048) }), 413);

    const native = await app.request('/v1/capabilities', { headers });
    expect(await native.json()).toEqual({ credential_expiry: 'absolute-deadline' });
    expect(native.headers.has('link')).toBe(false);
    expect(harness.hiveMemCalls()).toEqual(['GET /v1/capabilities']);
    for (const path of ['/dashboard-other', '/api/hive/upgrades/unknown', '/api/memory/dashboard-data', '/health']) {
      expect((await app.request(path)).headers.has('link')).toBe(false);
    }
    expect(await scrape(app)).toEqual([
      sample('dashboard_page', 'GET', '2xx'),
      sample('dashboard_login', 'POST', '3xx'),
      sample('dashboard_api', 'DELETE', '4xx', 2),
      sample('dashboard_page', 'other', '2xx'),
      sample('dashboard_api', 'POST', '4xx'),
    ].sort());
  });

  it('preserves the enrolled upgrade protocol and counts denied requests without forwarding them', async () => {
    const calls: unknown[] = [];
    const planHash = 'b'.repeat(64);
    const server = createServer(async (request, response) => {
      let body = '';
      for await (const chunk of request) body += chunk;
      calls.push([request.url, JSON.parse(body)]);
      if (request.url === '/apply') response.statusCode = 202;
      response.end(JSON.stringify(request.url === '/plan' ? { planHash } : { busy: true }));
    });
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(process.env['HIVE_COORDINATOR_SOCKET']!, resolve));
    try {
      const app = await harness.app();
      const headers = { cookie: harness.cookie(), origin, 'content-type': 'application/json' };
      expectNotice(await app.request('/api/hive/updates?key=private'), 401);
      expectNotice(await app.request('/api/hive/updates', { headers }), 200);
      const plan = await app.request('/api/hive/upgrades/plan', { method: 'POST', headers, body: '{}' });
      expectNotice(plan, 200);
      expect(await plan.json()).toEqual({ planHash });
      const apply = { method: 'POST', headers, body: JSON.stringify({ planHash }) };
      const denied = await app.request('/api/hive/upgrades/apply', { ...apply, headers: { ...headers, origin: 'https://other.example.com' } });
      expectNotice(denied, 403);
      expect(await denied.json()).toEqual({ error: 'Invalid request origin' });
      expectNotice(await app.request('/api/hive/upgrades/apply', apply), 202);

      const run = join(process.env['HIVE_HOME']!, 'run');
      mkdirSync(run, { recursive: true });
      const marker = join(run, 'maintenance.json');
      writeFileSync(marker, '{}');
      vi.stubEnv('HIVE_MANAGED_PROJECT', 'true');
      try {
        expectNotice(await app.request('/api/hive/upgrades/apply', apply), 503);
        const status = await app.request('/api/hive/upgrades/status', { headers });
        expectNotice(status, 200);
        expect(await status.json()).toEqual({ busy: true });
      } finally {
        unlinkSync(marker);
      }
      expect(calls).toEqual([['/plan', {}], ['/apply', { planHash }], ['/status', {}]]);
      expect(await scrape(app)).toEqual([
        sample('updates', 'GET', '4xx'),
        sample('updates', 'GET', '2xx'),
        sample('upgrade_plan', 'POST', '2xx'),
        sample('upgrade_apply', 'POST', '4xx'),
        sample('upgrade_apply', 'POST', '2xx'),
        sample('upgrade_apply', 'POST', '5xx'),
        sample('upgrade_status', 'GET', '2xx'),
      ].sort());
    } finally {
      server.close();
    }
  });
});
