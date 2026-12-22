// EMBERPATH_IAM_BRIDGE=off: Emberpath makes no call to Oathweave's admin API. The /api/iam/*
// proxy and the actor lifecycle answer 410 IAM_BRIDGE_DISABLED; reads that used Oathweave data
// come back without it.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { packageInfo } from '../../src/config/paths.js';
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
  it('reports the installed release on health and native updates without contacting the coordinator', async () => {
    const app = await harness.app();
    const { version } = packageInfo();
    const health = await app.request('/health');
    expect(await health.json()).toMatchObject({ version, release: version, protocol: 1 });
    const headers = { cookie: harness.cookie() };
    const updates = await app.request('/api/hive/updates', { headers });
    expect(await updates.json()).toMatchObject({ enabled: false, installed: version, canApply: false });
    const status = await app.request('/api/hive/status', { headers });
    const body = await status.json() as { apps: Array<{ key: string; checks: Array<{ name: string; message: string }> }> };
    const skew = body.apps.find(item => item.key === 'router')!.checks.filter(check => check.name === 'version-compatibility');
    expect(skew.every(check => check.message.startsWith('memory:'))).toBe(true);
    expect(harness.oathweaveCalls()).toEqual([]);
  });

  it('answers 410 on the Oathweave admin proxy, for reads and writes, and calls nothing', async () => {
    const app = await harness.app();
    await expectBridgeDisabled(await app.request('/api/iam/users?limit=5', { headers: { cookie: harness.cookie() } }));
    await expectBridgeDisabled(await app.request('/api/iam/users', json(harness.cookie(), { username: 'new-user' })));
    await expectBridgeDisabled(await app.request('/api/iam/service-accounts/sa-1', json(harness.cookie(), { active: false }, 'PATCH')));
    expect(harness.oathweaveCalls()).toEqual([]);
  });

  it('acknowledges a retained native actor receipt without calling the retired bridge', async () => {
    const app = await harness.app();
    const { prisma } = await import('../../src/storage/client.js');
    await prisma.actorEnrollment.update({ where: { actorId: 'agent-1' }, data: {
      encryptedSecrets: 'synthetic-encrypted-receipt', receiptExpiresAt: new Date(Date.now() + 60_000),
    } });
    const path = '/api/hive/actors/agent-1/receipt';
    expect((await app.request(path, { method: 'DELETE' })).status).toBe(401);
    const read = () => prisma.actorEnrollment.findUnique({ where: { actorId: 'agent-1' },
      select: { encryptedSecrets: true, receiptExpiresAt: true } });
    expect((await read())?.encryptedSecrets).toBe('synthetic-encrypted-receipt');
    expect((await app.request(path, { method: 'DELETE', headers: { cookie: harness.cookie() } })).status).toBe(200);
    expect(await read()).toEqual({ encryptedSecrets: null, receiptExpiresAt: null });
    expect(harness.oathweaveCalls()).toEqual([]);
  });

  it('still needs a signed-in operator before saying so', async () => {
    const app = await harness.app();
    expect((await app.request('/api/iam/users')).status).toBe(401);
  });

  it('refuses actor onboarding and rotation, which need Oathweave service accounts', async () => {
    const app = await harness.app();
    await expectBridgeDisabled(await app.request('/api/hive/actors', json(harness.cookie(), actorEnrollment)));
    await expectBridgeDisabled(await app.request('/api/hive/actors/agent-1/rotate', json(harness.cookie(), {})));
    expect(harness.oathweaveCalls()).toEqual([]);
  });

  it('still contains an actor on disable: router key off, HiveMem agent deactivated, Oathweave step skipped', async () => {
    await harness.enrollActor('agent-3');
    const app = await harness.app();
    const response = await app.request('/api/hive/actors/agent-3/disable', json(harness.cookie(), {}));
    expect(response.status).toBe(200);
    const body = await response.json() as { ok: boolean; steps: Array<Record<string, unknown>>; remediation: string | null };
    expect(body.ok).toBe(true);
    expect(body.steps).toEqual(expect.arrayContaining([
      expect.objectContaining({ service: 'iam', action: 'service-account.disable', resourceId: 'sa-agent-3', ok: false, skipped: 'IAM_BRIDGE_DISABLED', status: 410 }),
      expect.objectContaining({ service: 'router', action: 'client-key.disable', ok: true }),
      expect.objectContaining({ service: 'memory', action: 'agent.disable', ok: true }),
    ]));
    expect(body.remediation).toMatch(/deactivate it in Oathweave on the Ops server/u);
    expect(await harness.actorState('agent-3')).toEqual({ enrollmentStatus: 'contained', keyEnabled: false });
    expect(harness.hiveMemCalls()).toContain('PATCH /v1/agents/agent-3');
    expect(harness.oathweaveCalls()).toEqual([]);
  });

  it('leaves Oathweave out of the status page', async () => {
    const { buildHiveStatus } = await import('../../src/admin/app.js');
    const { loadEnv } = await import('../../src/config/env.js');
    const status = await buildHiveStatus(loadEnv());
    expect(status.apps.map((app) => app.key)).not.toContain('iam');
    expect(harness.oathweaveCalls()).toEqual([]);
  });

  it('lists actors without asking Oathweave', async () => {
    const app = await harness.app();
    const response = await app.request('/api/hive/actors', { headers: { cookie: harness.cookie() } });
    expect(response.status).toBe(200);
    expect(harness.oathweaveCalls()).toEqual([]);
  });
});
