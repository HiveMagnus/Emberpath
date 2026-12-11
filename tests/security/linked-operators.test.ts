import { Hono } from 'hono';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterEach, expect, it, vi } from 'vitest';
import type { AppVariables } from '../../src/types/app.js';

const users = vi.hoisted(() => ({ findUnique: vi.fn(), upsert: vi.fn() }));
vi.mock('../../src/storage/client.js', () => ({ prisma: { adminUser: users } }));

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

it('attributes Ops bearer requests to a local actor only for the verified Agent server', async () => {
  const issuer = 'https://ops.example.com/api/oathweave';
  vi.stubEnv('OATHWEAVE_ISSUER', issuer);
  vi.stubEnv('OATHWEAVE_JWKS_URL', issuer + '/oauth/jwks');
  vi.stubEnv('OATHWEAVE_USERINFO_URL', issuer + '/oauth/userinfo');
  vi.stubEnv('OATHWEAVE_AUDIENCE', 'emberpath@agents-one');
  vi.stubEnv('EMBERPATH_OATHWEAVE_IDENTITIES_JSON', '[]');
  const keys = await generateKeyPair('RS256');
  const jwks = { keys: [{ ...(await exportJWK(keys.publicKey)), kid: 'fixture' }] };
  let online = true;
  vi.stubGlobal('fetch', async (input: string) => input.endsWith('/jwks')
    ? Response.json(jwks) : online ? Response.json({ sub: 'fixture-user' }) : new Response(null, { status: 401 }));
  users.upsert.mockImplementation(async ({ create }) => ({ ...create }));
  const { verifyAdminSession, authenticateAdmin } = await import('../../src/security/admin-auth.js');
  const app = new Hono<{ Variables: AppVariables }>().get('/', async c => {
    const verified = await verifyAdminSession(c);
    return verified ? c.json({ id: verified.user.id, permissions: verified.permissions }) : c.json({}, 401);
  });
  const token = (agentServerId: string | undefined, scope = 'router:routing:read') => new SignJWT({
    actorType: 'USER', clientId: 'hivexui-agents--agents-one', sessionId: 'fixture-session', roles: ['FIXTURE'], permissions: [scope],
    ...(agentServerId === undefined ? {} : { hive_installation: agentServerId }),
  }).setProtectedHeader({ alg: 'RS256', kid: 'fixture' }).setIssuer(issuer).setSubject('fixture-user')
    .setAudience('emberpath@agents-one').setJti(crypto.randomUUID()).setIssuedAt().setExpirationTime('5m').sign(keys.privateKey);
  const send = async (jwt: string) => app.request('/', { headers: { authorization: 'Bearer ' + jwt } });
  const allowed = await send(await token('agents-one'));
  expect(allowed.status).toBe(200);
  expect(await allowed.json()).toMatchObject({ id: expect.stringMatching(/^oathweave-[a-f0-9]{64}$/), permissions: ['router:routing:read'] });
  expect(users.upsert).toHaveBeenCalledOnce();
  expect((await send(await token('agents-two'))).status).toBe(401);
  expect((await send(await token(undefined))).status).toBe(401);
  expect((await send(await token('agents-one', 'hivemem:workspaces:write'))).status).toBe(401);
  expect(await authenticateAdmin('operator', 'fixture-password')).toBeNull();
  online = false;
  expect((await send(await token('agents-one'))).status).toBe(401);
  expect(users.upsert).toHaveBeenCalledOnce();
});
