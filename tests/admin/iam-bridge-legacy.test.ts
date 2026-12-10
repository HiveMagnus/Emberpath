// EMBERPATH_IAM_BRIDGE=legacy (the default) keeps today's bridge: the /api/iam/* proxy and the
// actor lifecycle still reach Oathweave's admin API.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startBridgeHarness, type BridgeHarness } from './iam-bridge-harness.js';

let harness: BridgeHarness;
beforeAll(async () => { harness = await startBridgeHarness('legacy'); });
beforeEach(() => harness.reset());
afterAll(async () => harness.close());

describe('EMBERPATH_IAM_BRIDGE=legacy', () => {
  it('proxies the Oathweave admin API', async () => {
    const app = await harness.app();
    const response = await app.request('/api/iam/users?limit=5', { headers: { cookie: harness.cookie() } });
    expect(response.status).toBe(200);
    expect(harness.oathweaveCalls()).toContain('GET /api/v1/users?limit=5');
  });

  it('keeps the actor lifecycle writing to Oathweave', async () => {
    const app = await harness.app();
    const response = await app.request('/api/hive/actors/agent-1/disable', { method: 'POST', headers: { cookie: harness.cookie(), 'content-type': 'application/json' }, body: '{}' });
    expect(response.status).not.toBe(410);
    expect(harness.oathweaveCalls()).toContain('PATCH /api/v1/service-accounts/sa-1');
  });

  it('still probes Oathweave for the status page', async () => {
    const { buildHiveStatus } = await import('../../src/admin/app.js');
    const { loadEnv } = await import('../../src/config/env.js');
    const status = await buildHiveStatus(loadEnv());
    expect(status.apps.map((app) => app.key)).toContain('iam');
    expect(harness.oathweaveCalls()).toContain('GET /api/v1/health/ready');
  });

  it('lists actors with Oathweave data', async () => {
    const app = await harness.app();
    expect((await app.request('/api/hive/actors', { headers: { cookie: harness.cookie() } })).status).toBe(200);
    expect(harness.oathweaveCalls()).toEqual(expect.arrayContaining(['GET /api/v1/users?limit=200', 'GET /api/v1/service-accounts']));
  });
});
