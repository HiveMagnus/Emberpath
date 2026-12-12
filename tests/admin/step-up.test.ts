// Step-up with a fresh Oathweave ID token instead of a password, and the retired password
// endpoints (EMBERPATH_PASSWORD_RELAY is off by default).
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { exportJWK, generateKeyPair, SignJWT, type JWTPayload } from 'jose';
import { OATHWEAVE_JWKS_MAX_BYTES } from '@hivemagnus/hive-common/oathweave';

const ISSUER = 'https://identity.example.com/api/oathweave';
const JWKS_URL = 'https://identity.example.com/api/oathweave/oauth/jwks';
vi.stubEnv('OATHWEAVE_ISSUER', ISSUER);
vi.stubEnv('OATHWEAVE_JWKS_URL', JWKS_URL);
vi.stubEnv('OATHWEAVE_USERINFO_URL', 'https://identity.example.com/api/oathweave/oauth/userinfo');

const identity = vi.hoisted(() => ({
  issuer: 'https://identity.example.com/api/oathweave',
  subject: 'person-subject',
  sessionId: 'oathweave-session',
  displayName: 'Synthetic person',
  roles: ['SUPER_ADMIN'],
  permissions: ['*'],
  authenticatedAt: undefined as number | undefined,
}));
vi.mock('../../src/security/admin-identity.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/security/admin-identity.js')>()),
  configuredOathweaveVerifier: () => async () => ({ ...identity }),
}));

const { createAdminApp } = await import('../../src/admin/app.js');
const { prisma } = await import('../../src/storage/client.js');
const { forgetStepUps, forgetStepUpChallenges } = await import('../../src/security/step-up.js');
const { loadEnv } = await import('../../src/config/env.js');
const app = createAdminApp();

const user = { id: 'existing-user', username: 'admin', displayName: 'Existing operator', passwordHash: '!externally-managed', createdAt: new Date(), updatedAt: new Date() };
const bearer = { Authorization: 'Bearer obviously-fake-fixture', 'content-type': 'application/json' };
const keys = await generateKeyPair('RS256', { extractable: true });
const other = await generateKeyPair('RS256');
const jwks = { keys: [{ ...await exportJWK(keys.publicKey), kid: 'k1', alg: 'RS256', use: 'sig' }] };
let jwksAvailable = true;
/** When set, what the JWKS endpoint answers instead of the key set. */
let jwksAnswer: (() => Response) | undefined;

const now = () => Math.floor(Date.now() / 1000);
let nonce = '';
/** Start a step-up as HiveXUI does: the nonce goes into the authorization request. */
async function challenge(headers: Record<string, string> = bearer): Promise<Response> {
  const response = await app.request('/api/auth/step-up/challenge', { method: 'POST', headers });
  if (response.status === 200) nonce = ((await response.clone().json()) as { nonce: string }).nonce;
  return response;
}
function claims(extra: JWTPayload = {}): JWTPayload {
  return { iss: ISSUER, aud: 'hivexui-emberpath', sub: identity.subject, sid: identity.sessionId, iat: now(), exp: now() + 300, auth_time: now(), nonce, jti: 'id-1', ...extra };
}
function idToken(payload: JWTPayload = claims(), key: CryptoKey = keys.privateKey): Promise<string> {
  return new SignJWT(payload).setProtectedHeader({ alg: 'RS256', kid: 'k1' }).sign(key);
}
const send = (body: unknown, headers: Record<string, string> = bearer) => app.request('/api/auth/step-up', { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) });
/** A challenge, then the proof (built after the challenge, so it carries its nonce). */
async function stepUp(body: unknown | (() => Promise<unknown>), headers: Record<string, string> = bearer): Promise<Response> {
  await challenge(headers);
  return send(typeof body === 'function' ? await (body as () => Promise<unknown>)() : body, headers);
}
const proof = (payload?: () => JWTPayload, key?: CryptoKey) => async () => ({ idToken: await idToken(payload ? payload() : claims(), key) });
const sensitiveWrite = () => app.request('/api/client-keys', { method: 'POST', headers: bearer, body: JSON.stringify({ name: 'x' }) });

beforeAll(() => {
  vi.stubEnv('EMBERPATH_OATHWEAVE_IDENTITIES_JSON', JSON.stringify([{ issuer: identity.issuer, subject: identity.subject, localId: user.id }]));
});
beforeEach(() => {
  forgetStepUps();
  forgetStepUpChallenges();
  nonce = '';
  jwksAvailable = true;
  jwksAnswer = undefined;
  identity.authenticatedAt = Date.now() - 60 * 60_000; // signed in an hour ago
  vi.spyOn(prisma.adminUser, 'findUnique').mockResolvedValue(user);
  vi.spyOn(prisma.auditEvent, 'create').mockResolvedValue({} as never);
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === JWKS_URL && jwksAvailable) return jwksAnswer ? jwksAnswer() : Response.json(jwks);
    throw new Error('Unexpected outbound request to ' + url);
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('POST /api/auth/step-up', () => {
  it('turns a fresh ID token into a recent sign-in for the same session', async () => {
    const before = await sensitiveWrite();
    expect(before.status).toBe(403);
    expect(await before.json()).toMatchObject({ error: 'STEP_UP_REQUIRED' });

    const response = await stepUp(proof());
    expect(response.status).toBe(200);
    const body = await response.json() as { ok: boolean; authTime: string; recentUntil: string };
    expect(body.ok).toBe(true);
    expect(Date.parse(body.recentUntil) - Date.parse(body.authTime)).toBe(15 * 60_000);
    expect(prisma.auditEvent.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ action: 'auth.step_up' }) }));

    // The protected endpoint now runs (and refuses only the invalid body).
    const after = await sensitiveWrite();
    expect(after.status).not.toBe(403);
  });

  it('does not carry a step-up over to another Oathweave session of the same person', async () => {
    expect((await stepUp(proof())).status).toBe(200);
    identity.sessionId = 'another-session';
    try {
      expect((await sensitiveWrite()).status).toBe(403);
    } finally {
      identity.sessionId = 'oathweave-session';
    }
  });

  it('refuses a stale sign-in', async () => {
    const response = await stepUp(proof(() => claims({ auth_time: now() - 301 })));
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: 'REAUTH_STALE', reason: 'stale' });
    expect((await sensitiveWrite()).status).toBe(403);
  });

  it('honours EMBERPATH_STEP_UP_MAX_AGE_SECONDS', async () => {
    const env = loadEnv();
    env.EMBERPATH_STEP_UP_MAX_AGE_SECONDS = 30;
    try {
      expect(await (await stepUp(proof(() => claims({ auth_time: now() - 60 })))).json()).toMatchObject({ error: 'REAUTH_STALE' });
    } finally {
      env.EMBERPATH_STEP_UP_MAX_AGE_SECONDS = 300;
    }
  });

  it('refuses forged, wrong-audience, other-person, other-session and access tokens', async () => {
    const cases: Array<[() => JWTPayload, string, CryptoKey?]> = [
      [() => claims(), 'invalid_signature', other.privateKey],
      [() => claims({ aud: 'hivexui-magnus' }), 'invalid_audience'],
      [() => claims({ aud: 'emberpath' }), 'invalid_audience'],
      [() => claims({ iss: 'https://elsewhere.example.com' }), 'invalid_issuer'],
      [() => claims({ sub: 'someone-else' }), 'subject_mismatch'],
      [() => claims({ sid: 'another-session' }), 'session_mismatch'],
      [() => claims({ actorType: 'USER', clientId: 'hivexui-emberpath' }), 'not_an_id_token'],
      [() => claims({ exp: now() - 60, iat: now() - 400, auth_time: now() - 400 }), 'expired'],
      [() => claims({ nonce: 'another-nonce-0123456789' }), 'unknown_challenge'],
    ];
    for (const [payload, reason, key] of cases) {
      const response = await stepUp(proof(payload, key));
      expect(response.status).toBe(401);
      expect(await response.json()).toMatchObject({ error: 'REAUTH_INVALID', reason });
    }
    expect((await sensitiveWrite()).status).toBe(403);
  });

  it('refuses a sign-in from before the challenge (prompt=login), even inside the window', async () => {
    const response = await stepUp(proof(() => claims({ auth_time: now() - 120 })));
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: 'REAUTH_STALE', reason: 'before_request' });
  });

  it('uses a challenge once, and only for the user who started it', async () => {
    await challenge();
    const token = await idToken();
    expect((await send({ idToken: token })).status).toBe(200);
    expect(await (await send({ idToken: token })).json()).toMatchObject({ reason: 'unknown_challenge' });
    // A proof without any challenge.
    expect(await (await send({ idToken: await idToken(claims({ nonce: undefined })) })).json()).toMatchObject({ reason: 'unknown_challenge' });
    expect(await (await send({ idToken: 'not-a-jwt' })).json()).toMatchObject({ reason: 'unknown_challenge' });
  });

  it('describes the challenge it hands out', async () => {
    const response = await challenge();
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const body = await response.json() as Record<string, unknown>;
    expect(body).toMatchObject({ expiresIn: 600, maxAgeSeconds: 300, audiences: ['hivexui-emberpath'] });
    expect(String(body['nonce'])).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect((await app.request('/api/auth/step-up/challenge', { method: 'POST' })).status).toBe(401);
  });

  it('asks for a sign-in when the token has no auth_time', async () => {
    const payload = claims();
    delete payload['auth_time'];
    expect(await (await stepUp(async () => ({ idToken: await idToken({ ...payload, nonce }) }))).json()).toMatchObject({ error: 'REAUTH_REQUIRED', reason: 'missing_auth_time' });
  });

  it('accepts only the configured step-up clients', async () => {
    const env = loadEnv();
    env.EMBERPATH_STEP_UP_AUDIENCES = 'hivexui-partner';
    try {
      expect(await (await stepUp(proof())).json()).toMatchObject({ reason: 'invalid_audience' });
      expect((await stepUp(proof(() => claims({ aud: 'hivexui-partner' })))).status).toBe(200);
    } finally {
      delete env.EMBERPATH_STEP_UP_AUDIENCES;
    }
  });

  it('needs a body with an ID token and nothing else', async () => {
    for (const body of ['not json', {}, { idToken: '' }, { idToken: 'a.b.c', password: 'x' }]) {
      const response = await stepUp(body);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: 'REAUTH_REQUIRED' });
    }
  });

  it('needs a signed-in caller', async () => {
    const response = await app.request('/api/auth/step-up', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ idToken: await idToken() }) });
    expect(response.status).toBe(401);
  });

  it('answers 503, never an accept, when the keys are unavailable', async () => {
    jwksAvailable = false;
    const response = await stepUp(proof(undefined, other.privateKey));
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: 'REAUTH_UNAVAILABLE' });
  });

  it('answers 503 for an oversized or malformed key set, and accepts the proof once a key set is served', async () => {
    const env = loadEnv();
    // Another audience list makes a verifier that holds no keys yet, so each proof fetches them.
    env.EMBERPATH_STEP_UP_AUDIENCES = 'hivexui-key-set-bound';
    try {
      const valid = proof(() => claims({ aud: 'hivexui-key-set-bound' }));
      const oversized = JSON.stringify({ ...jwks, padding: 'x'.repeat(OATHWEAVE_JWKS_MAX_BYTES) });
      const refused: Array<() => Response> = [
        () => new Response(oversized, { headers: { 'content-type': 'application/json' } }),
        () => new Response('<html>Bad gateway</html>', { headers: { 'content-type': 'text/html' } }),
        () => Response.json({ keys: 'none' }),
      ];
      for (const answer of refused) {
        jwksAnswer = answer;
        const response = await stepUp(valid);
        expect(response.status).toBe(503);
        expect(await response.json()).toEqual({ error: 'REAUTH_UNAVAILABLE', reason: 'jwks_unavailable', message: 'Oathweave keys are unavailable; try again.' });
        expect((await sensitiveWrite()).status).toBe(403);
      }
      jwksAnswer = undefined;
      expect((await stepUp(valid)).status).toBe(200);
    } finally {
      delete env.EMBERPATH_STEP_UP_AUDIENCES;
    }
  });

  it('does not lock a person out after refused proofs', async () => {
    for (let attempt = 0; attempt < 12; attempt += 1) expect((await stepUp(proof(undefined, other.privateKey))).status).toBe(401);
    expect((await stepUp(proof())).status).toBe(200);
  });
});

describe('step-up without Oathweave, and for a password session', () => {
  it('answers 503 STEP_UP_UNAVAILABLE without Oathweave configuration', async () => {
    vi.stubEnv('OATHWEAVE_JWKS_URL', '');
    try {
      for (const path of ['/api/auth/step-up/challenge', '/api/auth/step-up']) {
        const response = await app.request(path, { method: 'POST', headers: bearer, body: JSON.stringify({ idToken: 'a.b.c' }) });
        expect(response.status).toBe(503);
        expect(await response.json()).toMatchObject({ error: 'STEP_UP_UNAVAILABLE' });
      }
    } finally {
      vi.stubEnv('OATHWEAVE_JWKS_URL', JWKS_URL);
    }
  });

  it('steps up an OS-mode session only with a proof linked to its account', async () => {
    const { SignJWT: Sign } = await import('jose');
    const secret = new TextEncoder().encode(loadEnv().HIVE_ROUTER_SECRET);
    const cookieToken = await new Sign({ sid: 'emberpath-session', username: 'admin', roles: ['router-admin'], permissions: ['*'], authMode: 'os' })
      .setProtectedHeader({ alg: 'HS256' }).setSubject(user.id).setIssuedAt().setExpirationTime('1h').sign(secret);
    vi.spyOn(prisma.adminSession, 'findFirst').mockResolvedValue({ sessionId: 'emberpath-session', userId: user.id, createdAt: new Date(Date.now() - 60 * 60_000), user } as never);
    const cookie = { cookie: 'hive_router_admin=' + cookieToken, 'content-type': 'application/json' };
    expect((await app.request('/api/client-keys', { method: 'POST', headers: cookie, body: '{}' })).status).toBe(403);

    vi.stubEnv('EMBERPATH_OATHWEAVE_IDENTITIES_JSON', '[]');
    expect(await (await stepUp(proof(() => claims({ sid: undefined })), cookie)).json()).toMatchObject({ error: 'REAUTH_INVALID', reason: 'not_linked' });
    vi.stubEnv('EMBERPATH_OATHWEAVE_IDENTITIES_JSON', JSON.stringify([{ issuer: identity.issuer, subject: identity.subject, localId: user.id }]));
    expect((await stepUp(proof(() => claims({ sid: undefined })), cookie)).status).toBe(200);
    expect((await app.request('/api/client-keys', { method: 'POST', headers: cookie, body: '{}' })).status).not.toBe(403);
  });
});

describe('local password authentication', () => {
  it('leaves OS (PAM) sign-in alone: it checks a local credential and relays nothing', async () => {
    const osAuth = await import('../../src/security/os-auth.js');
    vi.spyOn(osAuth, 'authenticateOsUser').mockResolvedValue(false);
    const response = await app.request('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'obviously-fake-password' }) });
    expect(response.status).not.toBe(410);
    expect(response.headers.get('deprecation')).toBeNull();
  });
});

describe('recent sign-in is for writes only', () => {
  // An OS-mode session signed in an hour ago: past the recent-sign-in window. (A resource bearer
  // token would be sent to the product APIs for /api/iam and /api/hive, so a session it is.)
  async function staleSession(): Promise<Record<string, string>> {
    const { SignJWT: Sign } = await import('jose');
    const secret = new TextEncoder().encode(loadEnv().HIVE_ROUTER_SECRET);
    const cookieToken = await new Sign({ sid: 'emberpath-session', username: 'admin', roles: ['router-admin'], permissions: ['*'], authMode: 'os' })
      .setProtectedHeader({ alg: 'HS256' }).setSubject(user.id).setIssuedAt().setExpirationTime('1h').sign(secret);
    vi.spyOn(prisma.adminSession, 'findFirst').mockResolvedValue({ sessionId: 'emberpath-session', userId: user.id, createdAt: new Date(Date.now() - 60 * 60_000), user } as never);
    return { cookie: 'hive_router_admin=' + cookieToken, 'content-type': 'application/json', origin: 'https://localhost:9443' };
  }
  const storedKey = { id: 'key-1', name: 'Synthetic key', keyPrefix: 'sk-synth', keyHash: 'synthetic-key-hash-never-returned', enabled: true, metadataJson: '{}', lastUsedAt: null, expiresAt: null, createdAt: new Date(), updatedAt: new Date() };
  const reads: Array<[string, string]> = [
    ['GET', '/api/client-keys'],
    ['HEAD', '/api/client-keys'],
    ['GET', '/api/client-keys/key-1/usage'],
    ['GET', '/api/hive/actors'],
    ['GET', '/api/hive/upgrades/status'],
    ['GET', '/api/iam/clients'],
    ['GET', '/api/iam/roles'],
    ['GET', '/api/iam/password-policy'],
    ['GET', '/api/iam/users'],
    ['GET', '/api/iam/users/missing-user'],
    ['GET', '/api/iam/service-accounts'],
    ['GET', '/api/iam/system-users'],
    ['GET', '/api/iam/groups'],
    ['GET', '/api/iam/enrollments/installations'],
  ];
  // Every write under the credential and policy paths. The client-key writes run against mocked
  // storage; the rest have invalid bodies or missing targets, so getting past the gate changes nothing.
  const clientKeyWrites: Array<[string, string, string?]> = [
    ['POST', '/api/client-keys', JSON.stringify({ name: 'Synthetic key' })],
    ['PUT', '/api/client-keys/key-1', JSON.stringify({ name: 'Renamed key' })],
    ['POST', '/api/client-keys/key-1/rotate'],
    ['DELETE', '/api/client-keys/key-1'],
  ];
  const writes: Array<[string, string, string?]> = [
    ...clientKeyWrites,
    ['POST', '/api/client-keys/operations/missing-operation', 'not json'],
    ['DELETE', '/api/client-keys/operations/missing-operation/receipt'],
    ['POST', '/api/hive/actors', 'not json'],
    ['POST', '/api/hive/actors/missing-actor/disable', JSON.stringify({ operationId: 'not-a-guid' })],
    ['POST', '/api/hive/actors/missing-actor/rotate', JSON.stringify({ operationId: 'not-a-guid' })],
    ['DELETE', '/api/hive/actors/missing-actor/receipt'],
    ['DELETE', '/api/hive/actors/missing-actor/operations/not-a-guid/receipt'],
    ['POST', '/api/hive/upgrades/plan', 'not json'],
    ['POST', '/api/hive/upgrades/apply', 'not json'],
    ['POST', '/api/iam/clients', '{}'],
    ['PATCH', '/api/iam/clients/missing-client', '{}'],
    ['POST', '/api/iam/clients/missing-client/rotate-secret', '{}'],
    ['DELETE', '/api/iam/clients/missing-client'],
    ['POST', '/api/iam/roles', '{}'],
    ['PATCH', '/api/iam/roles/missing-role', '{}'],
    ['DELETE', '/api/iam/roles/missing-role'],
    ['PUT', '/api/iam/password-policy', '{}'],
    ['PATCH', '/api/iam/password-policy', '{}'],
    ['POST', '/api/iam/users', '{}'],
    ['PATCH', '/api/iam/users/missing-user', '{}'],
    ['DELETE', '/api/iam/users/missing-user'],
    ['POST', '/api/iam/users/missing-user/roles', '{}'],
    ['DELETE', '/api/iam/users/missing-user/roles/missing-role'],
    ['POST', '/api/iam/users/missing-user/lock', '{}'],
    ['POST', '/api/iam/users/missing-user/unlock', '{}'],
    ['POST', '/api/iam/users/missing-user/rotate-password', '{}'],
    ['POST', '/api/iam/service-accounts', '{}'],
    ['PATCH', '/api/iam/service-accounts/missing-account', '{}'],
    ['DELETE', '/api/iam/service-accounts/missing-account'],
    ['POST', '/api/iam/service-accounts/missing-account/rotate', '{}'],
    ['POST', '/api/iam/system-users', '{}'],
    ['PATCH', '/api/iam/system-users/missing-user', '{}'],
    ['DELETE', '/api/iam/system-users/missing-user'],
    ['POST', '/api/iam/groups', '{}'],
    ['PATCH', '/api/iam/groups/missing-group', '{}'],
    ['DELETE', '/api/iam/groups/missing-group'],
    ['POST', '/api/iam/groups/missing-group/members', '{}'],
    ['DELETE', '/api/iam/groups/missing-group/members/missing-user'],
    ['POST', '/api/iam/groups/missing-group/roles', '{}'],
    ['DELETE', '/api/iam/groups/missing-group/roles/missing-role'],
    ['POST', '/api/iam/enrollments', '{}'],
    ['POST', '/api/iam/enrollments/missing-actor/rotate', '{}'],
    ['POST', '/api/iam/enrollments/missing-actor/disable', '{}'],
    ['POST', '/api/iam/enrollments/missing-actor/operations/missing-operation/resume', '{}'],
    ['DELETE', '/api/iam/enrollments/missing-actor/operations/missing-operation/receipt'],
    ['DELETE', '/api/iam/enrollments/missing-actor/receipt'],
  ];
  // Writes that only take access away, or are not credential changes, stay quick.
  const ungatedWrites: Array<[string, string, string?]> = [
    ['DELETE', '/api/iam/sessions/missing-session'],
    ['DELETE', '/api/iam/sessions/user/missing-user'],
    ['POST', '/api/iam/tokens/revoke', '{}'],
    ['POST', '/api/iam/system-users/check', '{}'],
  ];
  const request = (headers: Record<string, string>, method: string, path: string, body?: string) =>
    app.request(path, { method, headers, ...(body === undefined ? {} : { body }) });
  const errorOf = async (response: Response) => ((await response.clone().json().catch(() => ({}))) as { error?: string }).error;

  beforeEach(() => {
    vi.spyOn(prisma.clientApiKey, 'findMany').mockResolvedValue([storedKey] as never);
    vi.spyOn(prisma.clientApiKey, 'findUnique').mockResolvedValue(storedKey as never);
    vi.spyOn(prisma.trace, 'findMany').mockResolvedValue([]);
    vi.spyOn(prisma.clientApiKey, 'create').mockResolvedValue(storedKey as never);
    vi.spyOn(prisma.clientApiKey, 'update').mockResolvedValue(storedKey as never);
    vi.spyOn(prisma.clientApiKey, 'delete').mockResolvedValue(storedKey as never);
  });

  it('serves every credential and policy read to a session signed in long ago', async () => {
    const headers = await staleSession();
    for (const [method, path] of reads) {
      const response = await request(headers, method, path);
      expect.soft([401, 403], `${method} ${path}`).not.toContain(response.status);
      expect.soft(await errorOf(response), `${method} ${path}`).not.toBe('STEP_UP_REQUIRED');
    }
    for (const path of ['/api/client-keys', '/api/hive/actors', '/api/hive/upgrades/status']) expect((await request(headers, 'GET', path)).status).toBe(200);
    const list = await request(headers, 'GET', '/api/client-keys');
    expect(list.status).toBe(200);
    const text = await list.text();
    expect(JSON.parse(text)).toMatchObject({ data: [{ id: 'key-1', keyPrefix: 'sk-synth' }] });
    // No read hands out secret material: the stored hash stays inside, and no key is revealed.
    expect(text).not.toContain(storedKey.keyHash);
    expect(text).not.toMatch(/keyHash|apiKey|secret/i);
    const actors = await request(headers, 'GET', '/api/hive/actors');
    expect(actors.status).toBe(200);
    expect(await actors.text()).not.toContain(storedKey.keyHash);
  });

  it('asks a stale session to step up before every credential or policy write, and lets it through after', async () => {
    const headers = await staleSession();
    for (const [method, path, body] of writes) {
      const response = await request(headers, method, path, body);
      expect.soft(response.status, `${method} ${path}`).toBe(403);
      expect.soft(await errorOf(response), `${method} ${path}`).toBe('STEP_UP_REQUIRED');
    }
    for (const [method, path, body] of ungatedWrites) {
      expect.soft(await errorOf(await request(headers, method, path, body)), `${method} ${path}`).not.toBe('STEP_UP_REQUIRED');
    }
    // Refused at the gate: no handler ran.
    for (const write of [prisma.clientApiKey.create, prisma.clientApiKey.update, prisma.clientApiKey.delete]) expect(write).not.toHaveBeenCalled();

    expect((await stepUp(proof(() => claims({ sid: undefined })), headers)).status).toBe(200);
    for (const [method, path, body] of writes) {
      const response = await request(headers, method, path, body);
      expect.soft(await errorOf(response), `${method} ${path}`).not.toBe('STEP_UP_REQUIRED');
    }
    // The client-key writes now complete; a new or rotated key is revealed once, uncached.
    for (const [method, path, body] of clientKeyWrites) {
      const response = await request(headers, method, path, body);
      expect.soft(response.status, `${method} ${path}`).toBeLessThan(300);
      if (path === '/api/client-keys' || path.endsWith('/rotate')) {
        expect((await response.json() as { data: { apiKey: string } }).data.apiKey).toMatch(/^sk-/);
        expect(response.headers.get('cache-control')).toBe('no-store');
      }
    }
  });

  it('honours EMBERPATH_RECENT_AUTH_SECONDS', async () => {
    const env = loadEnv();
    const headers = await staleSession();
    env.EMBERPATH_RECENT_AUTH_SECONDS = 2 * 60 * 60; // the hour-old sign-in now counts as recent
    try {
      expect((await request(headers, 'POST', '/api/client-keys', JSON.stringify({ name: 'Synthetic key' }))).status).toBe(201);
      env.EMBERPATH_RECENT_AUTH_SECONDS = 60;
      const response = await stepUp(proof(() => claims({ sid: undefined })), headers);
      const body = await response.json() as { authTime: string; recentUntil: string };
      expect(Date.parse(body.recentUntil) - Date.parse(body.authTime)).toBe(60_000);
    } finally {
      env.EMBERPATH_RECENT_AUTH_SECONDS = 900;
    }
  });
});
