// EMBERPATH_IAM_BRIDGE=off: Emberpath makes no call to Oathweave's admin API. The /api/iam/*
// proxy and the actor lifecycle answer 410 IAM_BRIDGE_DISABLED; reads that used Oathweave data
// come back without it.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { actorEnrollment, startBridgeHarness, type BridgeHarness } from './iam-bridge-harness.js';

let harness: BridgeHarness;
beforeAll(async () => { harness = await startBridgeHarness('off'); });
beforeEach(() => harness.reset());
afterAll(async () => harness.close());

const json = (cookie: string, body: unknown, method = 'POST'): RequestInit => ({ method, headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(body) });

async function expectBridgeDisabled(response: Response): Promise<void> {
  expect(response.status).toBe(410);
  expect(response.headers.get('cache-control')).toBe('no-store');
  const body = await response.json() as Record<string, unknown>;
  expect(body).toMatchObject({ error: 'IAM_BRIDGE_DISABLED' });
  expect(String(body.message)).toMatch(/EMBERPATH_IAM_BRIDGE=off/u);
  expect(String(body.docs)).toMatch(/#turning-the-oathweave-bridge-off$/u);
}

describe('EMBERPATH_IAM_BRIDGE=off', () => {
  it('answers 410 on the Oathweave admin proxy, for reads and writes, and calls nothing', async () => {
    const app = await harness.app();
    await expectBridgeDisabled(await app.request('/api/iam/users?limit=5', { headers: { cookie: harness.cookie() } }));
    await expectBridgeDisabled(await app.request('/api/iam/users', json(harness.cookie(), { username: 'new-user' })));
    await expectBridgeDisabled(await app.request('/api/iam/service-accounts/sa-1', json(harness.cookie(), { active: false }, 'PATCH')));
    expect(harness.oathweaveCalls()).toEqual([]);
  });

  it('still needs a signed-in operator before saying so', async () => {
    const app = await harness.app();
    expect((await app.request('/api/iam/users')).status).toBe(401);
  });

  it('refuses the actor lifecycle that creates and changes Oathweave service accounts', async () => {
    const app = await harness.app();
    await expectBridgeDisabled(await app.request('/api/hive/actors', json(harness.cookie(), actorEnrollment)));
    await expectBridgeDisabled(await app.request('/api/hive/actors/agent-1/disable', json(harness.cookie(), {})));
    await expectBridgeDisabled(await app.request('/api/hive/actors/agent-1/rotate', json(harness.cookie(), {})));
    expect(harness.oathweaveCalls()).toEqual([]);
  });

  it('lists actors without asking Oathweave', async () => {
    const app = await harness.app();
    const response = await app.request('/api/hive/actors', { headers: { cookie: harness.cookie() } });
    expect(response.status).toBe(200);
    expect(harness.oathweaveCalls()).toEqual([]);
  });
});
